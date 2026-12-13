import { ErrorCode } from '../../cross/common/constants';
import { buildData, buildError } from '../../cross/errors/either';
import { clipAndMerge, RecordingsService } from './recordings.service';

const d = (iso: string) => new Date(iso);

describe('clipAndMerge', () => {
  const from = d('2026-12-12T03:00:00Z');
  const to = d('2026-12-13T03:00:00Z');

  it('clips blocks straddling the day bounds', () => {
    expect(
      clipAndMerge(
        [
          { start: d('2026-12-12T01:00:00Z'), end: d('2026-12-12T05:00:00Z') },
          { start: d('2026-12-13T01:00:00Z'), end: d('2026-12-13T05:00:00Z') },
        ],
        from,
        to,
      ),
    ).toEqual([
      { start: from, end: d('2026-12-12T05:00:00Z') },
      { start: d('2026-12-13T01:00:00Z'), end: to },
    ]);
  });

  it('sorts, merges adjacent and overlapping blocks, keeps gaps, drops outsiders', () => {
    expect(
      clipAndMerge(
        [
          { start: d('2026-12-12T09:00:00Z'), end: d('2026-12-12T10:00:00Z') },
          { start: d('2026-12-12T05:00:00Z'), end: d('2026-12-12T07:00:00Z') },
          { start: d('2026-12-12T07:00:00Z'), end: d('2026-12-12T08:00:00Z') },
          { start: d('2026-12-12T06:00:00Z'), end: d('2026-12-12T07:30:00Z') },
          { start: d('2026-12-11T05:00:00Z'), end: d('2026-12-11T07:00:00Z') },
        ],
        from,
        to,
      ),
    ).toEqual([
      { start: d('2026-12-12T05:00:00Z'), end: d('2026-12-12T08:00:00Z') },
      { start: d('2026-12-12T09:00:00Z'), end: d('2026-12-12T10:00:00Z') },
    ]);
  });
});

describe('RecordingsService', () => {
  let cameraAccessor: { findById: jest.Mock };
  let dvrAccessor: { findCredentialsBySpaceId: jest.Mock };
  let dvrClient: { searchRecordings: jest.Mock };
  let alertEventAccessor: { listMarkers: jest.Mock };
  let service: RecordingsService;

  beforeEach(() => {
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
            start: d('2026-12-12T02:00:00Z'),
            end: d('2026-12-12T04:00:00Z'),
          },
        ]),
      ),
    };
    alertEventAccessor = {
      listMarkers: jest.fn().mockResolvedValue([
        {
          id: 'evt-1',
          alertType: 'intruder',
          detectedAt: d('2026-12-12T14:03:21Z'),
        },
      ]),
    };
    service = new RecordingsService(
      cameraAccessor as never,
      dvrAccessor as never,
      dvrClient as never,
      alertEventAccessor as never,
    );
  });

  it('cuts the day in the recorder zone and answers clipped segments and markers', async () => {
    const result = await service.list('space-1', 'cam-1', '2026-12-12');

    expect(dvrClient.searchRecordings).toHaveBeenCalledWith(
      expect.anything(),
      '3',
      d('2026-12-12T03:00:00Z'),
      d('2026-12-13T03:00:00Z'),
      'America/Montevideo',
    );
    expect(alertEventAccessor.listMarkers).toHaveBeenCalledWith(
      'space-1',
      'cam-1',
      d('2026-12-12T03:00:00Z'),
      d('2026-12-13T03:00:00Z'),
    );
    expect(result).toEqual(
      buildData({
        timezone: 'America/Montevideo',
        segments: [
          {
            start: '2026-12-12T03:00:00.000Z',
            end: '2026-12-12T04:00:00.000Z',
          },
        ],
        markers: [
          {
            eventId: 'evt-1',
            at: '2026-12-12T14:03:21.000Z',
            level: 'intruder',
          },
        ],
      }),
    );
  });

  it('refuses an impossible calendar day', async () => {
    expect(await service.list('space-1', 'cam-1', '2026-02-31')).toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
    });
  });

  it('refuses a missing or disabled camera and a space without a recorder', async () => {
    cameraAccessor.findById.mockResolvedValueOnce(null);
    expect(await service.list('s', 'c', '2026-12-12')).toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
    cameraAccessor.findById.mockResolvedValueOnce({
      id: 'c',
      isEnabled: false,
    });
    expect(await service.list('s', 'c', '2026-12-12')).toMatchObject({
      code: ErrorCode.CONFLICT,
    });
    dvrAccessor.findCredentialsBySpaceId.mockResolvedValueOnce(null);
    expect(await service.list('s', 'c', '2026-12-12')).toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });

  it('passes a recorder failure through without touching the database for markers', async () => {
    dvrClient.searchRecordings.mockResolvedValue(
      buildError(ErrorCode.UPSTREAM_ERROR, 'bad'),
    );

    expect(await service.list('s', 'c', '2026-12-12')).toMatchObject({
      code: ErrorCode.UPSTREAM_ERROR,
    });
    expect(alertEventAccessor.listMarkers).not.toHaveBeenCalled();
  });
});
