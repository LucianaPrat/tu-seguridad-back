import { EnvNames, ErrorCode } from '../../cross/common/constants';
import { buildData, buildError } from '../../cross/errors/either';
import { PlaybackService } from './playback.service';

const AT = new Date('2026-12-12T14:00:00Z');

describe('PlaybackService', () => {
  let cameraAccessor: { findById: jest.Mock };
  let dvrAccessor: { findCredentialsBySpaceId: jest.Mock };
  let dvrClient: { searchRecordings: jest.Mock; playbackUrl: jest.Mock };
  let publisher: { publish: jest.Mock; unpublish: jest.Mock };
  let enabled: boolean;
  let budget: number | undefined;
  let service: PlaybackService;

  const create = (userId = 1, at = AT, scale = 4) =>
    service.create('space-1', userId, 'cam-1', at, scale);

  beforeEach(() => {
    enabled = true;
    budget = undefined;
    cameraAccessor = {
      findById: jest
        .fn()
        .mockResolvedValue({ id: 'cam-1', externalId: '3', isEnabled: true }),
    };
    dvrAccessor = {
      findCredentialsBySpaceId: jest.fn().mockResolvedValue({
        url: 'http://dvr.local',
        username: 'admin',
        password: 'secret',
        timezone: 'America/Montevideo',
      }),
    };
    dvrClient = {
      searchRecordings: jest.fn().mockResolvedValue(
        buildData([
          {
            start: new Date('2026-12-12T13:00:00Z'),
            end: new Date('2026-12-12T15:00:00Z'),
          },
        ]),
      ),
      playbackUrl: jest.fn().mockReturnValue(buildData('rtsp://pb-source')),
    };
    publisher = {
      publish: jest.fn((name: string) =>
        Promise.resolve(
          buildData({
            protocol: 'hls',
            url: `http://media.local/${name}/index.m3u8`,
          }),
        ),
      ),
      unpublish: jest.fn().mockResolvedValue(buildData(null)),
    };
    service = new PlaybackService(
      cameraAccessor as never,
      dvrAccessor as never,
      dvrClient as never,
      publisher,
      {
        get: (name: string, fallback?: unknown) =>
          name === EnvNames.MEDIAMTX_ENABLED
            ? enabled
            : name === EnvNames.PLAYBACK_SCALE_BUDGET
              ? (budget ?? fallback)
              : undefined,
      } as never,
    );
  });

  it('publishes pb-<uuid> with the scale and tcp, and answers the session', async () => {
    const result = await create();

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toMatchObject({
      protocol: 'hls',
      startedAt: AT.toISOString(),
      scale: 4,
    });
    expect(result.data.url).toBe(
      `http://media.local/pb-${result.data.sessionId}/index.m3u8`,
    );
    expect(publisher.publish).toHaveBeenCalledWith(
      `pb-${result.data.sessionId}`,
      'rtsp://pb-source',
      { rtspScale: 4, rtspTransport: 'tcp' },
    );
    // Searched a small window around `at`, in the recorder zone.
    expect(dvrClient.searchRecordings).toHaveBeenCalledWith(
      expect.anything(),
      '3',
      new Date(AT.getTime() - 1_000),
      new Date(AT.getTime() + 60_000),
      'America/Montevideo',
    );
  });

  it('refuses before any database work when streaming is off', async () => {
    enabled = false;

    expect(await create()).toMatchObject({
      ok: false,
      code: ErrorCode.CONFLICT,
    });
    expect(cameraAccessor.findById).not.toHaveBeenCalled();
  });

  it('answers NO_RECORDING for a time inside a gap', async () => {
    dvrClient.searchRecordings.mockResolvedValue(
      buildData([
        {
          start: new Date('2026-12-12T14:00:30Z'),
          end: new Date('2026-12-12T15:00:00Z'),
        },
      ]),
    );

    expect(await create()).toMatchObject({
      ok: false,
      code: ErrorCode.NO_RECORDING,
    });
    expect(publisher.publish).not.toHaveBeenCalled();
  });

  it('treats a segment end as exclusive', async () => {
    dvrClient.searchRecordings.mockResolvedValue(
      buildData([{ start: new Date('2026-12-12T13:00:00Z'), end: AT }]),
    );

    expect(await create()).toMatchObject({ code: ErrorCode.NO_RECORDING });
  });

  it('refuses a missing or disabled camera and a space without a recorder', async () => {
    cameraAccessor.findById.mockResolvedValueOnce(null);
    expect(await create()).toMatchObject({ code: ErrorCode.NOT_FOUND });

    cameraAccessor.findById.mockResolvedValueOnce({
      id: 'cam-1',
      isEnabled: false,
    });
    expect(await create()).toMatchObject({ code: ErrorCode.CONFLICT });

    dvrAccessor.findCredentialsBySpaceId.mockResolvedValueOnce(null);
    expect(await create()).toMatchObject({ code: ErrorCode.NOT_FOUND });
  });

  it('passes a recorder failure through', async () => {
    dvrClient.searchRecordings.mockResolvedValue(
      buildError(ErrorCode.UPSTREAM_TIMEOUT, 'slow'),
    );

    expect(await create()).toMatchObject({ code: ErrorCode.UPSTREAM_TIMEOUT });
  });

  it('ends the user previous session when a new one starts, and nobody else', async () => {
    const first = await create(1);
    const other = await create(2);
    const second = await create(1);
    if (!first.ok || !other.ok || !second.ok) throw new Error('setup');

    expect(publisher.unpublish).toHaveBeenCalledTimes(1);
    expect(publisher.unpublish).toHaveBeenCalledWith(
      `pb-${first.data.sessionId}`,
    );
    expect(service.resolve(`pb-${first.data.sessionId}`)).toBeUndefined();
    expect(service.resolve(`pb-${other.data.sessionId}`)).toBeDefined();
    expect(service.resolve(`pb-${second.data.sessionId}`)).toBeDefined();
  });

  it('keeps the previous session when the new publish fails', async () => {
    const first = await create(1);
    if (!first.ok) throw new Error('setup');
    publisher.publish.mockResolvedValueOnce(
      buildError(ErrorCode.UPSTREAM_ERROR, 'down'),
    );

    await create(1);

    expect(publisher.unpublish).not.toHaveBeenCalled();
    expect(service.resolve(`pb-${first.data.sessionId}`)).toBeDefined();
  });

  describe('scale budget', () => {
    const granted = async (userId: number, scale: number) => {
      const r = await create(userId, AT, scale);
      if (!r.ok) throw new Error('setup');
      return r.data.scale;
    };

    it('grants the request when alone', async () => {
      expect(await granted(1, 16)).toBe(16);
    });

    it('gives a 16x request 8 when another user holds 8x', async () => {
      await granted(2, 8);
      expect(await granted(1, 16)).toBe(8);
    });

    it('rounds down to an allowed scale under a small budget', async () => {
      budget = 5;
      expect(await granted(1, 16)).toBe(4);
    });

    it('still grants 1x when the budget is exhausted', async () => {
      budget = 4;
      await granted(2, 4);
      expect(await granted(1, 16)).toBe(1);
    });

    it('does not count the caller own previous session', async () => {
      await granted(1, 16);
      expect(await granted(1, 16)).toBe(16);
    });

    it('publishes the effective scale', async () => {
      await granted(2, 8);
      await granted(1, 16);
      expect(publisher.publish).toHaveBeenLastCalledWith(
        expect.any(String),
        'rtsp://pb-source',
        { rtspScale: 8, rtspTransport: 'tcp' },
      );
    });
  });

  describe('delete', () => {
    it('removes the path of the owner session', async () => {
      const made = await create(1);
      if (!made.ok) throw new Error('setup');

      await service.delete(made.data.sessionId, 'space-1', 1);

      expect(publisher.unpublish).toHaveBeenCalledWith(
        `pb-${made.data.sessionId}`,
      );
      expect(service.resolve(`pb-${made.data.sessionId}`)).toBeUndefined();
    });

    it('does nothing for an unknown id, another user or another space', async () => {
      const made = await create(1);
      if (!made.ok) throw new Error('setup');

      await service.delete('nope', 'space-1', 1);
      await service.delete(made.data.sessionId, 'space-1', 2);
      await service.delete(made.data.sessionId, 'space-2', 1);

      expect(publisher.unpublish).not.toHaveBeenCalled();
      expect(service.resolve(`pb-${made.data.sessionId}`)).toBeDefined();
    });
  });

  describe('resolve', () => {
    it('ignores a path that is not a playback path', () => {
      expect(service.resolve('camera-uuid')).toBeUndefined();
    });
  });

  describe('sweep', () => {
    it('drops sessions idle more than 90 s and keeps the rest', async () => {
      const idle = await create(1);
      const busy = await create(2);
      if (!idle.ok || !busy.ok) throw new Error('setup');

      const later = Date.now() + 100_000;
      // The hook touching a session resets its clock.
      jest.spyOn(Date, 'now').mockReturnValue(later - 10_000);
      service.resolve(`pb-${busy.data.sessionId}`);
      jest.restoreAllMocks();

      await service.sweep(later);

      expect(publisher.unpublish).toHaveBeenCalledTimes(1);
      expect(publisher.unpublish).toHaveBeenCalledWith(
        `pb-${idle.data.sessionId}`,
      );
      expect(service.resolve(`pb-${idle.data.sessionId}`)).toBeUndefined();
      expect(service.resolve(`pb-${busy.data.sessionId}`)).toBeDefined();
    });

    it('drops the session and does not throw when the media server refuses', async () => {
      const made = await create(1);
      if (!made.ok) throw new Error('setup');
      publisher.unpublish.mockResolvedValue(
        buildError(ErrorCode.UPSTREAM_ERROR, 'down'),
      );

      await expect(
        service.sweep(Date.now() + 100_000),
      ).resolves.toBeUndefined();

      expect(service.resolve(`pb-${made.data.sessionId}`)).toBeUndefined();
    });
  });
});
