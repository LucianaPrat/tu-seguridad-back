import request from 'supertest';
import { authAs, loginAs } from './utils/auth-as';
import {
  bootstrapE2eApp,
  E2eContext,
  ensureAdminSeeded,
  SeededAdmin,
} from './utils/bootstrap-e2e-app';
import { E2E_PASSWORD, seedMember, seedTenant } from './utils/seed-tenant';
import { truncateAll } from './utils/truncate-all';
import { typedBody } from './utils/typed-body';

interface CameraBody {
  id: string;
  externalId: string;
  name: string;
  isConfigured: boolean;
  isEnabled: boolean;
  monitorMode: string;
  alertType: string | null;
  confidenceThreshold: number | null;
  minPollSeconds: number | null;
  status: string;
  latestSnapshotUrl: string | null;
  lastSnapshotAt: string | null;
}

interface DvrBody {
  id: string;
  url: string;
  username: string;
  cameraCount: number;
  lastTestOk: boolean | null;
}

interface SnapshotBody {
  id: string;
  url: string;
  byteSize: number;
}

interface ErrorBody {
  code: string;
  message: string;
}

describe('DVR, cameras and snapshots (e2e)', () => {
  let ctx: E2eContext;
  let admin: SeededAdmin;
  let token: string;

  beforeAll(async () => {
    ctx = await bootstrapE2eApp();
  });

  afterAll(async () => {
    await ctx.app.close();
  });

  beforeEach(async () => {
    await truncateAll(ctx.prisma);
    admin = await ensureAdminSeeded(ctx.prisma);
    token = await authAs(ctx.httpServer);
    ctx.fakeDvrClient.reachable = true;
    ctx.fakeStreamPublisher.reachable = true;
    ctx.fakeStreamPublisher.published = [];
    ctx.fakeDvrClient.channels = [
      {
        externalId: 'ch1',
        name: 'Channel 1',
        location: 'Gate',
        status: 'online',
      },
      {
        externalId: 'ch2',
        name: 'Channel 2',
        location: null,
        status: 'offline',
      },
    ];
  });

  function auth(bearer = token) {
    return { Authorization: `Bearer ${bearer}` };
  }

  function configureDvr(bearer = token) {
    return request(ctx.httpServer).put('/api/v1/dvr').set(auth(bearer)).send({
      url: 'http://192.168.1.10:8000',
      username: 'dvr-admin',
      password: 'dvr-password',
      timezone: 'America/Argentina/Buenos_Aires',
    });
  }

  async function listCameras(bearer = token): Promise<CameraBody[]> {
    const res = await request(ctx.httpServer)
      .get('/api/v1/cameras')
      .set(auth(bearer));
    expect(res.status).toBe(200);
    return typedBody<CameraBody[]>(res);
  }

  it('rejects a camera list without a token', async () => {
    const res = await request(ctx.httpServer).get('/api/v1/cameras');
    expect(res.status).toBe(401);
  });

  it('discovers the recorder channels and never answers with its password', async () => {
    const res = await configureDvr();

    expect(res.status).toBe(200);
    const body = typedBody<DvrBody>(res);
    expect(body).toMatchObject({ cameraCount: 2, lastTestOk: true });
    expect(JSON.stringify(body)).not.toContain('dvr-password');

    const cameras = await listCameras();
    expect(cameras.map((camera) => camera.externalId)).toEqual(['ch1', 'ch2']);
    expect(cameras[0]).toMatchObject({
      name: 'Channel 1',
      isConfigured: false,
      latestSnapshotUrl: null,
    });
  });

  it('stores nothing when the recorder cannot be reached', async () => {
    ctx.fakeDvrClient.reachable = false;

    const res = await configureDvr();

    expect(res.status).toBe(502);
    const detail = await request(ctx.httpServer).get('/api/v1/dvr').set(auth());
    expect(detail.status).toBe(404);
  });

  it('keeps the saved configuration on rediscovery and unconfigures a vanished channel', async () => {
    await configureDvr();
    const [first, second] = await listCameras();

    const configured = await request(ctx.httpServer)
      .put(`/api/v1/cameras/${first.id}`)
      .set(auth())
      .send({ name: 'Front door', monitorMode: 'full', alertType: 'intruder' });
    expect(configured.status).toBe(200);
    const configuredSecond = await request(ctx.httpServer)
      .put(`/api/v1/cameras/${second.id}`)
      .set(auth())
      .send({ monitorMode: 'full', alertType: 'suspicious' });
    expect(configuredSecond.status).toBe(200);

    ctx.fakeDvrClient.channels = [
      {
        externalId: 'ch1',
        name: 'Channel 1 renamed upstream',
        status: 'online',
      },
    ];
    const rediscovered = await request(ctx.httpServer)
      .post('/api/v1/dvr/discovery')
      .set(auth());
    expect(rediscovered.status).toBe(200);

    const cameras = await listCameras();
    expect(cameras).toHaveLength(2);
    expect(cameras.find((camera) => camera.externalId === 'ch1')).toMatchObject(
      { name: 'Front door', alertType: 'intruder', isConfigured: true },
    );
    // The channel the recorder stopped reporting keeps its row and its zones,
    // and stops being monitored until it comes back.
    expect(cameras.find((camera) => camera.externalId === 'ch2')).toMatchObject(
      { isConfigured: false },
    );
  });

  it('refuses recorder-owned fields on a camera update', async () => {
    await configureDvr();
    const [camera] = await listCameras();

    const res = await request(ctx.httpServer)
      .put(`/api/v1/cameras/${camera.id}`)
      .set(auth())
      .send({ externalId: 'ch99', status: 'online' });

    expect(res.status).toBe(400);
  });

  it('saves the per-camera detection tuning and serves it back', async () => {
    await configureDvr();
    const [camera] = await listCameras();

    const res = await request(ctx.httpServer)
      .put(`/api/v1/cameras/${camera.id}`)
      .set(auth())
      .send({
        alertType: 'intruder',
        confidenceThreshold: 0.6,
        minPollSeconds: 30,
      });

    expect(res.status).toBe(200);
    expect(typedBody<CameraBody>(res)).toMatchObject({
      confidenceThreshold: 0.6,
      minPollSeconds: 30,
    });
  });

  /**
   * Refused rather than clamped: the ladder's fastest rung is five seconds
   * here, so a floor of one would be accepted and then do nothing.
   */
  it('refuses a poll floor the scheduler could never honour', async () => {
    await configureDvr();
    const [camera] = await listCameras();

    const res = await request(ctx.httpServer)
      .put(`/api/v1/cameras/${camera.id}`)
      .set(auth())
      .send({ alertType: 'intruder', minPollSeconds: 1 });

    expect(res.status).toBe(400);
    expect(typedBody<ErrorBody>(res).code).toBe('VALIDATION_ERROR');
  });

  it('refuses a confidence threshold outside zero to one', async () => {
    await configureDvr();
    const [camera] = await listCameras();

    const res = await request(ctx.httpServer)
      .put(`/api/v1/cameras/${camera.id}`)
      .set(auth())
      .send({ alertType: 'intruder', confidenceThreshold: 1.5 });

    expect(res.status).toBe(400);
  });

  it('refuses full-frame monitoring without an alert level', async () => {
    await configureDvr();
    const [camera] = await listCameras();

    const res = await request(ctx.httpServer)
      .put(`/api/v1/cameras/${camera.id}`)
      .set(auth())
      .send({ monitorMode: 'full' });

    expect(res.status).toBe(400);
    expect(typedBody<ErrorBody>(res).code).toBe('VALIDATION_ERROR');
  });

  it("keeps camera configuration out of a guest's hands", async () => {
    await configureDvr();
    const [camera] = await listCameras();
    await seedMember(ctx.prisma, admin.spaceId, 'member@example.com', {
      role: 'guest',
      cameraIds: [camera.id],
    });
    const memberToken = await loginAs(
      ctx.httpServer,
      'member@example.com',
      E2E_PASSWORD,
    );

    const read = await request(ctx.httpServer)
      .get(`/api/v1/cameras/${camera.id}`)
      .set(auth(memberToken));
    expect(read.status).toBe(200);

    const write = await request(ctx.httpServer)
      .put(`/api/v1/cameras/${camera.id}`)
      .set(auth(memberToken))
      .send({ name: 'Member rename' });
    expect(write.status).toBe(403);
  });

  it('stores a captured frame and serves the bytes only to its own space', async () => {
    await configureDvr();
    const [camera] = await listCameras();

    const captured = await request(ctx.httpServer)
      .post(`/api/v1/cameras/${camera.id}/snapshots`)
      .set(auth());
    expect(captured.status).toBe(201);
    const snapshot = typedBody<SnapshotBody>(captured);
    expect(snapshot.url).toBe(`/api/v1/snapshots/${snapshot.id}`);

    const bytes = await request(ctx.httpServer)
      .get(snapshot.url)
      .set(auth())
      .buffer(true);
    expect(bytes.status).toBe(200);
    expect(bytes.headers['content-type']).toBe('image/jpeg');
    expect(bytes.headers['cache-control']).toBe('private, no-cache');
    expect(bytes.headers['etag']).toBeDefined();

    // Same id, new bytes on every capture: the browser must revalidate instead
    // of answering a refresh from its own cache.
    const revalidated = await request(ctx.httpServer)
      .get(snapshot.url)
      .set(auth())
      .set('If-None-Match', bytes.headers['etag'])
      .buffer(true);
    expect(revalidated.status).toBe(304);

    const listed = await listCameras();
    expect(listed[0].latestSnapshotUrl).toBe(snapshot.url);
    expect(listed[0].lastSnapshotAt).not.toBeNull();
    expect(JSON.stringify(listed)).not.toContain('fake-snapshot-bytes');

    const other = await seedTenant(
      ctx.prisma,
      'other-owner@example.com',
      'Other space',
    );
    const otherToken = await loginAs(
      ctx.httpServer,
      other.email,
      other.password,
    );
    const stolen = await request(ctx.httpServer)
      .get(snapshot.url)
      .set(auth(otherToken));
    expect(stolen.status).toBe(404);
    expect(typedBody<ErrorBody>(stolen).code).toBe('NOT_FOUND');
  });

  it('marks a camera offline when the recorder stops answering', async () => {
    await configureDvr();
    const [camera] = await listCameras();
    ctx.fakeDvrClient.reachable = false;

    const captured = await request(ctx.httpServer)
      .post(`/api/v1/cameras/${camera.id}/snapshots`)
      .set(auth());

    expect(captured.status).toBe(504);
    const [refreshed] = await listCameras();
    expect(refreshed.status).toBe('offline');
  });

  describe('recordings and playback', () => {
    interface RecordingsBody {
      timezone: string;
      segments: { start: string; end: string }[];
      markers: { eventId: string; at: string; level: string }[];
    }
    interface PlaybackBody {
      sessionId: string;
      protocol: string;
      url: string;
      startedAt: string;
      scale: number;
    }

    // The configured recorder zone is Buenos Aires, UTC-3: local 10:00-12:00
    // on 2026-12-12 is 13:00-15:00Z.
    const DAY = '2026-12-12';
    const SEGMENT = {
      start: new Date('2026-12-12T13:00:00Z'),
      end: new Date('2026-12-12T15:00:00Z'),
    };

    async function firstCamera() {
      await configureDvr();
      const [camera] = await listCameras();
      ctx.fakeDvrClient.recordings = [SEGMENT];
      return camera;
    }

    function startPlayback(
      cameraId: string,
      body: Record<string, unknown>,
      bearer = token,
    ) {
      return request(ctx.httpServer)
        .post(`/api/v1/cameras/${cameraId}/playback`)
        .set(auth(bearer))
        .send(body);
    }

    function authorize(path: string, bearer = token) {
      return request(ctx.httpServer)
        .post('/api/v1/streaming/authorize')
        .send({ action: 'read', path, protocol: 'hls', token: bearer });
    }

    beforeEach(() => {
      ctx.fakeDvrClient.recordings = [];
      ctx.fakeStreamPublisher.unpublished = [];
    });

    it('lists the day segments and this space markers', async () => {
      const camera = await firstCamera();
      await ctx.prisma.alertEvent.create({
        data: {
          spaceId: admin.spaceId,
          cameraId: camera.id,
          cameraLabelSnapshot: camera.name,
          alertType: 'suspicious',
          detectedAt: new Date('2026-12-12T14:00:00Z'),
        },
      });
      await ctx.prisma.alertEvent.create({
        data: {
          spaceId: admin.spaceId,
          cameraId: camera.id,
          cameraLabelSnapshot: camera.name,
          alertType: 'intruder',
          detectedAt: new Date('2026-12-13T14:00:00Z'), // another day
        },
      });

      const res = await request(ctx.httpServer)
        .get(`/api/v1/cameras/${camera.id}/recordings?day=${DAY}`)
        .set(auth());

      expect(res.status).toBe(200);
      const body = typedBody<RecordingsBody>(res);
      expect(body.timezone).toBe('America/Argentina/Buenos_Aires');
      expect(body.segments).toEqual([
        {
          start: SEGMENT.start.toISOString(),
          end: SEGMENT.end.toISOString(),
        },
      ]);
      expect(body.markers).toEqual([
        expect.objectContaining({
          at: '2026-12-12T14:00:00.000Z',
          level: 'suspicious',
        }),
      ]);
    });

    it('rejects a malformed day', async () => {
      const camera = await firstCamera();

      const res = await request(ctx.httpServer)
        .get(`/api/v1/cameras/${camera.id}/recordings?day=12-12-2026`)
        .set(auth());

      expect(res.status).toBe(400);
    });

    it('answers 404 for a camera in another space', async () => {
      const camera = await firstCamera();
      const other = await seedTenant(
        ctx.prisma,
        'recordings-thief@example.com',
        'Other space',
      );
      const otherToken = await loginAs(
        ctx.httpServer,
        other.email,
        other.password,
      );

      const res = await request(ctx.httpServer)
        .get(`/api/v1/cameras/${camera.id}/recordings?day=${DAY}`)
        .set(auth(otherToken));

      expect(res.status).toBe(404);
    });

    it('reports a recorder that does not answer', async () => {
      const camera = await firstCamera();
      ctx.fakeDvrClient.reachable = false;

      const res = await request(ctx.httpServer)
        .get(`/api/v1/cameras/${camera.id}/recordings?day=${DAY}`)
        .set(auth());

      expect(res.status).toBe(502);
    });

    it('opens a playback session, which only its owner can read and then stop', async () => {
      const camera = await firstCamera();

      const res = await startPlayback(camera.id, {
        at: '2026-12-12T14:00:00Z',
        scale: 4,
      });

      expect(res.status).toBe(201);
      const body = typedBody<PlaybackBody>(res);
      expect(body).toMatchObject({
        protocol: 'hls',
        startedAt: '2026-12-12T14:00:00.000Z',
        scale: 4,
      });
      expect(body.url).toContain(`pb-${body.sessionId}`);
      expect(ctx.fakeStreamPublisher.published[0]).toMatchObject({
        pathName: `pb-${body.sessionId}`,
        options: { rtspScale: 4, rtspTransport: 'tcp' },
      });

      expect((await authorize(`pb-${body.sessionId}`)).status).toBe(200);

      const other = await seedTenant(
        ctx.prisma,
        'playback-thief@example.com',
        'Other space',
      );
      const otherToken = await loginAs(
        ctx.httpServer,
        other.email,
        other.password,
      );
      expect((await authorize(`pb-${body.sessionId}`, otherToken)).status).toBe(
        403,
      );
      // A foreign delete is a silent no-op.
      const foreign = await request(ctx.httpServer)
        .delete(`/api/v1/playback/${body.sessionId}`)
        .set(auth(otherToken));
      expect(foreign.status).toBe(204);
      expect(ctx.fakeStreamPublisher.unpublished).toEqual([]);

      const stopped = await request(ctx.httpServer)
        .delete(`/api/v1/playback/${body.sessionId}`)
        .set(auth());
      expect(stopped.status).toBe(204);
      expect(ctx.fakeStreamPublisher.unpublished).toEqual([
        `pb-${body.sessionId}`,
      ]);
      expect((await authorize(`pb-${body.sessionId}`)).status).toBe(403);

      // Idempotent.
      const again = await request(ctx.httpServer)
        .delete(`/api/v1/playback/${body.sessionId}`)
        .set(auth());
      expect(again.status).toBe(204);
    });

    it('ends the previous session when a new one starts', async () => {
      const camera = await firstCamera();
      const first = typedBody<PlaybackBody>(
        await startPlayback(camera.id, {
          at: '2026-12-12T14:00:00Z',
          scale: 1,
        }),
      );

      await startPlayback(camera.id, { at: '2026-12-12T14:30:00Z', scale: 2 });

      expect(ctx.fakeStreamPublisher.unpublished).toEqual([
        `pb-${first.sessionId}`,
      ]);
    });

    it('answers 404 NO_RECORDING for a time with no footage', async () => {
      const camera = await firstCamera();

      const res = await startPlayback(camera.id, {
        at: '2026-12-12T20:00:00Z',
        scale: 1,
      });

      expect(res.status).toBe(404);
      expect(typedBody<ErrorBody>(res).code).toBe('NO_RECORDING');
      expect(ctx.fakeStreamPublisher.published).toEqual([]);
    });

    it('rejects a scale outside 1, 2, 3, 4, 8, 16 and an offset-less time', async () => {
      const camera = await firstCamera();

      expect(
        (
          await startPlayback(camera.id, {
            at: '2026-12-12T14:00:00Z',
            scale: 5,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await startPlayback(camera.id, {
            at: '2026-12-12T14:00:00',
            scale: 1,
          })
        ).status,
      ).toBe(400);
    });

    it('refuses a disabled camera', async () => {
      const camera = await firstCamera();
      await request(ctx.httpServer)
        .put(`/api/v1/cameras/${camera.id}`)
        .set(auth())
        .send({ isEnabled: false, alertType: 'intruder' });

      const res = await startPlayback(camera.id, {
        at: '2026-12-12T14:00:00Z',
        scale: 1,
      });

      expect(res.status).toBe(409);
    });
  });

  describe('live streaming', () => {
    interface LiveStreamBody {
      protocol: string;
      url: string;
    }

    function authorize(body: Record<string, unknown>) {
      return request(ctx.httpServer)
        .post('/api/v1/streaming/authorize')
        .send(body);
    }

    async function liveUrlFor(cameraId: string, bearer = token) {
      const res = await request(ctx.httpServer)
        .get(`/api/v1/cameras/${cameraId}/live`)
        .set(auth(bearer));
      return res;
    }

    it('hands the browser a playable url and keeps the recorder password out of it', async () => {
      await configureDvr();
      const [camera] = await listCameras();

      const res = await liveUrlFor(camera.id);

      expect(res.status).toBe(200);
      const body = typedBody<LiveStreamBody>(res);
      expect(body.protocol).toBe('hls');
      expect(body.url).toContain(camera.id);
      expect(JSON.stringify(body)).not.toContain('dvr-password');

      // The credential did reach the media server — it is the only thing that
      // can open the RTSP connection — it just never reached the response.
      const published = ctx.fakeStreamPublisher.published;
      expect(published).toHaveLength(1);
      expect(published[0].pathName).toBe(camera.id);
      expect(published[0].sourceUrl).toContain('dvr-admin');
    });

    it('streams a camera that has no monitor configuration yet', async () => {
      await configureDvr();
      const [camera] = await listCameras();
      expect(camera.isConfigured).toBe(false);

      const res = await liveUrlFor(camera.id);

      expect(res.status).toBe(200);
    });

    it('refuses a disabled camera', async () => {
      await configureDvr();
      const [camera] = await listCameras();
      const disabled = await request(ctx.httpServer)
        .put(`/api/v1/cameras/${camera.id}`)
        .set(auth())
        // `alertType` rides along because a full-frame camera cannot be saved
        // without one, and a discovered channel arrives full-frame with none.
        .send({ isEnabled: false, alertType: 'intruder' });
      expect(disabled.status).toBe(200);

      const res = await liveUrlFor(camera.id);

      expect(res.status).toBe(409);
      expect(typedBody<ErrorBody>(res).code).toBe('CONFLICT');
    });

    it('rejects a live url request without a token', async () => {
      await configureDvr();
      const [camera] = await listCameras();

      const res = await request(ctx.httpServer).get(
        `/api/v1/cameras/${camera.id}/live`,
      );

      expect(res.status).toBe(401);
    });

    it('answers 404 for a camera in another space', async () => {
      await configureDvr();
      const [camera] = await listCameras();
      const other = await seedTenant(
        ctx.prisma,
        'stream-thief@example.com',
        'Other space',
      );
      const otherToken = await loginAs(
        ctx.httpServer,
        other.email,
        other.password,
      );

      const res = await liveUrlFor(camera.id, otherToken);

      expect(res.status).toBe(404);
    });

    it('reports a media server that refuses the registration', async () => {
      await configureDvr();
      const [camera] = await listCameras();
      ctx.fakeStreamPublisher.reachable = false;

      const res = await liveUrlFor(camera.id);

      expect(res.status).toBe(502);
    });

    it('admits a reader whose token names the camera space', async () => {
      await configureDvr();
      const [camera] = await listCameras();

      const res = await authorize({
        action: 'read',
        path: camera.id,
        protocol: 'hls',
        token,
      });

      expect(res.status).toBe(200);
      expect(typedBody<{ authorized: boolean }>(res).authorized).toBe(true);
    });

    // A granted publish would let a caller push their own video into a camera
    // path, and the dashboard would render it as that camera's feed.
    it('refuses publish on a camera path', async () => {
      await configureDvr();
      const [camera] = await listCameras();

      const res = await authorize({
        action: 'publish',
        path: camera.id,
        protocol: 'rtsp',
        token,
      });

      expect(res.status).toBe(403);
    });

    it('refuses a reader with no token', async () => {
      await configureDvr();
      const [camera] = await listCameras();

      const res = await authorize({ action: 'read', path: camera.id });

      expect(res.status).toBe(401);
    });

    it('refuses a reader whose token belongs to another space', async () => {
      await configureDvr();
      const [camera] = await listCameras();
      const other = await seedTenant(
        ctx.prisma,
        'segment-thief@example.com',
        'Other space',
      );
      const otherToken = await loginAs(
        ctx.httpServer,
        other.email,
        other.password,
      );

      const res = await authorize({
        action: 'read',
        path: camera.id,
        protocol: 'hls',
        token: otherToken,
      });

      expect(res.status).toBe(404);
    });

    // The hook's pipe runs `whitelist` without `forbidNonWhitelisted`, so an
    // undeclared field is stripped rather than refused: a 400 here would make
    // the media server deny every viewer at once.
    it('accepts every field the media server sends, declared or not', async () => {
      await configureDvr();
      const [camera] = await listCameras();

      const res = await authorize({
        action: 'read',
        path: camera.id,
        protocol: 'hls',
        token,
        user: '',
        password: '',
        ip: '127.0.0.1',
        id: 'session-id',
        query: '',
        userAgent: 'hls.js',
        aFieldFromALaterRelease: 'stripped, not refused',
      });

      expect(res.status).toBe(200);
    });
  });

  it('hides a deleted camera from reads while its alert history keeps its label', async () => {
    await configureDvr();
    const [camera] = await listCameras();
    await ctx.prisma.alertEvent.create({
      data: {
        spaceId: admin.spaceId,
        cameraId: camera.id,
        cameraLabelSnapshot: 'Channel 1 – Gate',
        alertType: 'intruder',
        detectedAt: new Date(),
      },
    });

    const deleted = await request(ctx.httpServer)
      .delete(`/api/v1/cameras/${camera.id}`)
      .set(auth());
    expect(deleted.status).toBe(200);

    // The media server keeps a path until it is told otherwise, and a path for
    // a camera nobody can read would sit in its config for the life of the
    // process.
    expect(ctx.fakeStreamPublisher.unpublished).toContain(camera.id);

    const cameras = await listCameras();
    expect(cameras.map((entry) => entry.id)).not.toContain(camera.id);
    const detail = await request(ctx.httpServer)
      .get(`/api/v1/cameras/${camera.id}`)
      .set(auth());
    expect(detail.status).toBe(404);

    const event = await ctx.prisma.alertEvent.findFirst({
      where: { spaceId: admin.spaceId },
    });
    expect(event).toMatchObject({
      cameraId: camera.id,
      cameraLabelSnapshot: 'Channel 1 – Gate',
      alertType: 'intruder',
    });
  });
});
