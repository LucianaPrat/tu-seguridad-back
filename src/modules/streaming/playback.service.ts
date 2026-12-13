import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Interval } from '@nestjs/schedule';
import { randomUUID } from 'node:crypto';
import { EnvNames, ErrorCode } from '../../cross/common/constants';
import { buildData, buildError, Either } from '../../cross/errors/either';
import { CameraAccessorService } from '../../data/accessors/camera.accessor';
import { DvrAccessorService } from '../../data/accessors/dvr.accessor';
import { DvrClientPort } from '../dvr/dvr-client.port';
import { PLAYBACK_SCALES, PlaybackSessionDto } from './dto/playback.dto';
import { StreamPublisherPort } from './stream-publisher.port';

/** Every playback path starts with this; live paths are bare camera ids. */
export const PLAYBACK_PATH_PREFIX = 'pb-';

/** The playlist is re-requested every few seconds, so 90 s idle means gone. */
const IDLE_TTL_MS = 90_000;
const SWEEP_INTERVAL_MS = 30_000;

/** Search window around `at`: enough to find the block holding it, no more. */
const LOOKBEHIND_MS = 1_000;
const LOOKAHEAD_MS = 60_000;

export interface PlaybackSession {
  spaceId: string;
  cameraId: string;
  userId: number;
  scale: number;
  lastSeenAt: number;
}

/**
 * One MediaMTX path per viewer: two people on one camera sit at different
 * times and speeds, so the camera id cannot name a playback path the way it
 * names a live one. A path is `pb-<uuid>`; the session map is what lets the
 * authorization hook turn that name back into a camera and an owner.
 *
 * Seek and speed change are a new session, not a mutation: the recorder fixes
 * start and `Scale` when the RTSP connection is made, so the only way to move
 * is a new path. The previous one is removed at once, which is also what keeps
 * one viewer from holding several recorder streams (~1-11 Mbps each).
 *
 * ponytail: in-memory map, single API process (PM2 runs one, per ops). Move
 * the sessions to the DB or Redis if the API is ever scaled out, otherwise a
 * session created on one process is unknown to the hook on another.
 *
 * ponytail: the budget is static per space, checked against this map. Live
 * views also use the uplink and are not counted. Upgrade = measure the uplink
 * or count live readers.
 *
 * Deliberately does not depend on `LiveStreamService`: the hook there depends
 * on this, so the reverse edge would be a cycle.
 */
@Injectable()
export class PlaybackService {
  private readonly logger = new Logger(PlaybackService.name);
  private readonly sessions = new Map<string, PlaybackSession>();

  constructor(
    private readonly cameraAccessor: CameraAccessorService,
    private readonly dvrAccessor: DvrAccessorService,
    private readonly dvrClient: DvrClientPort,
    private readonly publisher: StreamPublisherPort,
    private readonly configService: ConfigService,
  ) {}

  async create(
    spaceId: string,
    userId: number,
    cameraId: string,
    at: Date,
    scale: number,
  ): Promise<Either<PlaybackSessionDto>> {
    // First, for the reason live does it: streaming off must cost no database
    // round trip and never decrypt the recorder password.
    if (!this.configService.get<boolean>(EnvNames.MEDIAMTX_ENABLED)) {
      return buildError(
        ErrorCode.CONFLICT,
        'Playback is not configured on this deployment',
      );
    }

    const camera = await this.cameraAccessor.findById(spaceId, cameraId);
    if (!camera) {
      return buildError(ErrorCode.NOT_FOUND, `Camera ${cameraId} not found`);
    }
    if (!camera.isEnabled) {
      return buildError(ErrorCode.CONFLICT, `Camera ${camera.id} is disabled`);
    }

    const dvr = await this.dvrAccessor.findCredentialsBySpaceId(spaceId);
    if (!dvr) {
      return buildError(
        ErrorCode.NOT_FOUND,
        'This space has no recorder configured',
      );
    }
    const connection = {
      url: dvr.url,
      username: dvr.username,
      password: dvr.password,
    };

    // The recorder ignores `endtime` and streams past a gap's edge, so asking
    // for a time with no footage would publish a path that never plays.
    const found = await this.dvrClient.searchRecordings(
      connection,
      camera.externalId,
      new Date(at.getTime() - LOOKBEHIND_MS),
      new Date(at.getTime() + LOOKAHEAD_MS),
      dvr.timezone,
    );
    if (!found.ok) {
      return found;
    }
    if (!found.data.some((s) => s.start <= at && at < s.end)) {
      return buildError(
        ErrorCode.NO_RECORDING,
        'Nothing is recorded at that time',
      );
    }

    const source = this.dvrClient.playbackUrl(
      connection,
      camera.externalId,
      at,
      dvr.timezone,
    );
    if (!source.ok) {
      return source;
    }

    // Others only: creating this session replaces the caller's own. 1x is
    // always granted, even over budget: at 1x the user at least sees footage.
    const budget = this.configService.get<number>(
      EnvNames.PLAYBACK_SCALE_BUDGET,
      16,
    );
    const othersScale = [...this.sessions.values()]
      .filter((s) => s.spaceId === spaceId && s.userId !== userId)
      .reduce((sum, s) => sum + s.scale, 0);
    const cap = Math.min(scale, budget - othersScale);
    const effective = Math.max(
      1,
      ...PLAYBACK_SCALES.filter((allowed) => allowed <= cap),
    );

    const sessionId = randomUUID();
    const published = await this.publisher.publish(
      `${PLAYBACK_PATH_PREFIX}${sessionId}`,
      source.data,
      { rtspScale: effective, rtspTransport: 'tcp' },
    );
    if (!published.ok) {
      return published;
    }

    // After the publish succeeds: a failed one must not cost the viewer the
    // session they already had.
    await this.removeSessionsOf(spaceId, userId);
    this.sessions.set(sessionId, {
      spaceId,
      cameraId: camera.id,
      userId,
      scale: effective,
      lastSeenAt: Date.now(),
    });

    return buildData({
      sessionId,
      protocol: published.data.protocol,
      url: published.data.url,
      startedAt: at.toISOString(),
      scale: effective,
    });
  }

  /**
   * Idempotent and silent about foreign ids: an unknown session and someone
   * else's answer the same, so the route discloses nothing about which ids
   * exist.
   */
  async delete(
    sessionId: string,
    spaceId: string,
    userId: number,
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session?.spaceId === spaceId && session.userId === userId) {
      await this.drop(sessionId);
    }
  }

  /**
   * For the authorization hook: the session behind a `pb-*` path, with its
   * idle clock reset. The hook fires for every playlist and segment, so a
   * viewer actually watching never idles out.
   */
  resolve(pathName: string): PlaybackSession | undefined {
    if (!pathName.startsWith(PLAYBACK_PATH_PREFIX)) {
      return undefined;
    }
    const session = this.sessions.get(
      pathName.slice(PLAYBACK_PATH_PREFIX.length),
    );
    if (session) {
      session.lastSeenAt = Date.now();
    }
    return session;
  }

  /** Public so the spec can drive it; the scheduler calls it every 30 s. */
  @Interval('playback-sweep', SWEEP_INTERVAL_MS)
  async sweep(now: number = Date.now()): Promise<void> {
    const idle = [...this.sessions]
      .filter(([, s]) => now - s.lastSeenAt > IDLE_TTL_MS)
      .map(([id]) => id);
    await Promise.all(idle.map((id) => this.drop(id)));
  }

  private async removeSessionsOf(
    spaceId: string,
    userId: number,
  ): Promise<void> {
    const previous = [...this.sessions]
      .filter(([, s]) => s.spaceId === spaceId && s.userId === userId)
      .map(([id]) => id);
    await Promise.all(previous.map((id) => this.drop(id)));
  }

  /**
   * Forgets the session first, then asks the media server to drop the path.
   * Best-effort on the second half: a path that survives admits nobody, since
   * the hook refuses any `pb-*` with no session, so a failure is a warning and
   * never an error for the request that triggered it.
   */
  private async drop(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
    const removed = await this.publisher.unpublish(
      `${PLAYBACK_PATH_PREFIX}${sessionId}`,
    );
    if (!removed.ok) {
      this.logger.warn(
        `could not remove the media server path for playback ${sessionId}: ${removed.message}`,
      );
    }
  }
}
