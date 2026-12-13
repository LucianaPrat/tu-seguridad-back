import { Injectable } from '@nestjs/common';
import { Camera } from '@prisma/client';
import { ErrorCode } from '../../cross/common/constants';
import { buildData, buildError, Either } from '../../cross/errors/either';
import { AlertEventAccessorService } from '../../data/accessors/alert-event.accessor';
import { CameraAccessorService } from '../../data/accessors/camera.accessor';
import { DvrAccessorService } from '../../data/accessors/dvr.accessor';
import { DvrClientPort, RecordedSegment } from '../dvr/dvr-client.port';
import { dayBounds } from '../dvr/recorder-time';
import { RecordingsDto } from './dto/recordings.dto';

/**
 * Merges blocks that touch or overlap, after clipping them to the day.
 *
 * The recorder answers whole blocks (~2 h each) and a block can straddle
 * midnight, so clipping is what keeps the timeline inside its own day. Blocks
 * that abut are merged because the player draws one bar, not a seam at every
 * file boundary.
 */
export function clipAndMerge(
  segments: RecordedSegment[],
  from: Date,
  to: Date,
): RecordedSegment[] {
  const clipped = segments
    .map((s) => ({
      start: s.start < from ? from : s.start,
      end: s.end > to ? to : s.end,
    }))
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.start.getTime() - b.start.getTime());

  const merged: RecordedSegment[] = [];
  for (const s of clipped) {
    const last = merged[merged.length - 1];
    if (last && s.start <= last.end) {
      if (s.end > last.end) {
        last.end = s.end;
      }
    } else {
      merged.push({ ...s });
    }
  }
  return merged;
}

/** `2026-02-31` matches the DTO pattern and is still not a day. */
function isRealDay(day: string): boolean {
  const [y, m, d] = day.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

@Injectable()
export class RecordingsService {
  constructor(
    private readonly cameraAccessor: CameraAccessorService,
    private readonly dvrAccessor: DvrAccessorService,
    private readonly dvrClient: DvrClientPort,
    private readonly alertEventAccessor: AlertEventAccessorService,
  ) {}

  /**
   * One day of a camera's timeline: what the recorder holds plus this space's
   * alerts for the camera. Not gated on `MEDIAMTX_ENABLED` — browsing the
   * timeline touches only the recorder and the database, never the media server.
   *
   * Markers come from the database, not the recorder: the recorder records
   * continuously and has no per-event segments, so "where something happened"
   * is only known to this product.
   */
  async list(
    spaceId: string,
    cameraId: string,
    day: string,
  ): Promise<Either<RecordingsDto>> {
    if (!isRealDay(day)) {
      return buildError(ErrorCode.VALIDATION_ERROR, `${day} is not a date`);
    }

    const camera = await this.cameraAccessor.findById(spaceId, cameraId);
    if (!camera) {
      return buildError(ErrorCode.NOT_FOUND, `Camera ${cameraId} not found`);
    }
    const unusable = this.rejectUnusable(camera);
    if (unusable) {
      return unusable;
    }

    const dvr = await this.dvrAccessor.findCredentialsBySpaceId(spaceId);
    if (!dvr) {
      return buildError(
        ErrorCode.NOT_FOUND,
        'This space has no recorder configured',
      );
    }

    const { start, end } = dayBounds(day, dvr.timezone);
    const found = await this.dvrClient.searchRecordings(
      { url: dvr.url, username: dvr.username, password: dvr.password },
      camera.externalId,
      start,
      end,
      dvr.timezone,
    );
    if (!found.ok) {
      return found;
    }

    const markers = await this.alertEventAccessor.listMarkers(
      spaceId,
      camera.id,
      start,
      end,
    );

    return buildData({
      timezone: dvr.timezone,
      segments: clipAndMerge(found.data, start, end).map((s) => ({
        start: s.start.toISOString(),
        end: s.end.toISOString(),
      })),
      markers: markers.map((m) => ({
        eventId: m.id,
        at: m.detectedAt.toISOString(),
        level: m.alertType,
      })),
    });
  }

  /** Same switch as live: a disabled camera is not browsable either. */
  private rejectUnusable(camera: Camera): Either<never> | undefined {
    return camera.isEnabled
      ? undefined
      : buildError(ErrorCode.CONFLICT, `Camera ${camera.id} is disabled`);
  }
}
