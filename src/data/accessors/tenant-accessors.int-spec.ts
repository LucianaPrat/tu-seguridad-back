import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { EnvNames } from '../../cross/common/constants';
import { DEFAULT_MENU_ACCESS } from '../../cross/common/permissions';
import { CredentialHashService } from '../../cross/crypto/credential-hash.service';
import { FieldEncryptionService } from '../../cross/crypto/field-encryption.service';
import { AlertEventAccessorService } from './alert-event.accessor';
import { AuthTokenAccessorService } from './auth-token.accessor';
import { CameraAccessorService } from './camera.accessor';
import { DvrAccessorService } from './dvr.accessor';
import { EventDeliveryAccessorService } from './event-delivery.accessor';
import { InvitationAccessorService } from './invitation.accessor';
import { SnapshotAccessorService } from './snapshot.accessor';
import { SpaceMemberAccessorService } from './space-member.accessor';
import { UserFaceIdentityAccessorService } from './user-face-identity.accessor';
import { MonitorZoneAccessorService } from './zone.accessor';
import { truncateAll } from '../../../test/utils/truncate-all';

const ENCRYPTION_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

describe('tenant-scoped accessors (int)', () => {
  const prisma = new PrismaService({
    datasourceUrl: process.env.DATABASE_URL_TEST,
  });
  const config = new ConfigService({
    [EnvNames.DVR_PASSWORD_ENCRYPTION_KEY]: ENCRYPTION_KEY,
  });
  const credentialHash = new CredentialHashService();
  const dvrAccessor = new DvrAccessorService(
    prisma,
    new FieldEncryptionService(config),
  );
  const cameraAccessor = new CameraAccessorService(prisma);
  const zoneAccessor = new MonitorZoneAccessorService(prisma);
  const snapshotAccessor = new SnapshotAccessorService(prisma);
  const authTokenAccessor = new AuthTokenAccessorService(
    prisma,
    credentialHash,
  );
  const invitationAccessor = new InvitationAccessorService(
    prisma,
    credentialHash,
  );
  const faceIdentityAccessor = new UserFaceIdentityAccessorService(
    prisma,
    credentialHash,
  );
  const alertEventAccessor = new AlertEventAccessorService(prisma);
  const deliveryAccessor = new EventDeliveryAccessorService(prisma);
  const spaceMemberAccessor = new SpaceMemberAccessorService(prisma);

  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await truncateAll(prisma);
  });

  async function createTenant(name: string) {
    const user = await prisma.user.create({
      data: {
        email: `${name}@example.com`,
        passwordHash: 'bcrypt-hash',
        firstName: name,
        lastName: 'User',
        phone: '+10000000000',
      },
    });
    const space = await prisma.space.create({
      data: { name: `${name} space`, createdByUserId: user.id },
    });
    await prisma.spaceMember.create({
      data: {
        spaceId: space.id,
        userId: user.id,
        role: 'admin',
        menuAccess: DEFAULT_MENU_ACCESS.admin,
        cameraIds: [],
      },
    });
    const dvr = await dvrAccessor.upsertConfiguration(space.id, {
      url: `http://${name}.local`,
      username: `${name}-dvr`,
      password: `${name}-password`,
      timezone: 'UTC',
    });
    const camera = await cameraAccessor.create(space.id, {
      dvrId: dvr.id,
      externalId: `${name}-channel-1`,
      name: `${name} camera`,
      isConfigured: true,
    });
    if (!camera) {
      throw new Error('tenant camera creation unexpectedly failed');
    }
    return { user, space, dvr, camera };
  }

  it('does not find, update, delete, or read a Space B resource through Space A', async () => {
    const tenantA = await createTenant('alpha');
    const tenantB = await createTenant('bravo');
    const snapshot = await snapshotAccessor.create(tenantB.space.id, {
      cameraId: tenantB.camera.id,
      data: Buffer.from('image-b'),
      mimeType: 'image/jpeg',
      byteSize: 7,
      sha256: 'b'.repeat(64),
      capturedAt: new Date(),
    });
    if (!snapshot) {
      throw new Error('snapshot creation unexpectedly failed');
    }

    await expect(
      cameraAccessor.findById(tenantA.space.id, tenantB.camera.id),
    ).resolves.toBeNull();
    await expect(
      cameraAccessor.update(tenantA.space.id, tenantB.camera.id, {
        name: 'stolen name',
      }),
    ).resolves.toBeNull();
    await expect(
      cameraAccessor.softDelete(tenantA.space.id, tenantB.camera.id),
    ).resolves.toBe(false);
    await expect(
      snapshotAccessor.findById(tenantA.space.id, snapshot.id),
    ).resolves.toBeNull();
    await expect(
      snapshotAccessor.findById(tenantB.space.id, snapshot.id),
    ).resolves.toMatchObject({ id: snapshot.id });
  });

  it('hides logical deletes from normal reads while retaining historical snapshots', async () => {
    const tenant = await createTenant('soft-delete');
    const zone = await zoneAccessor.create(tenant.space.id, {
      cameraId: tenant.camera.id,
      x: '0',
      y: '0',
      width: '100',
      height: '100',
      alertType: 'intruder',
    });
    const snapshot = await snapshotAccessor.create(tenant.space.id, {
      cameraId: tenant.camera.id,
      data: Buffer.from('image-history'),
      mimeType: 'image/jpeg',
      byteSize: 13,
      sha256: 'a'.repeat(64),
      capturedAt: new Date(),
    });
    if (!zone || !snapshot) {
      throw new Error('fixture creation unexpectedly failed');
    }

    expect(await zoneAccessor.softDelete(tenant.space.id, zone.id)).toBe(true);
    expect(await zoneAccessor.findById(tenant.space.id, zone.id)).toBeNull();
    expect(
      await cameraAccessor.softDelete(tenant.space.id, tenant.camera.id),
    ).toBe(true);
    expect(
      await cameraAccessor.findById(tenant.space.id, tenant.camera.id),
    ).toBeNull();
    expect(await cameraAccessor.findPollableBySpace(tenant.space.id)).toEqual(
      [],
    );
    expect(
      await snapshotAccessor.findById(tenant.space.id, snapshot.id),
    ).toMatchObject({
      id: snapshot.id,
    });
  });

  it('keeps one live snapshot row per camera and refuses another space', async () => {
    const tenantA = await createTenant('live-frame');
    const tenantB = await createTenant('live-frame-other');
    const row = (bytes: string, capturedAt: string) => ({
      cameraId: tenantA.camera.id,
      data: Buffer.from(bytes),
      mimeType: 'image/jpeg',
      byteSize: bytes.length,
      sha256: 'e'.repeat(64),
      capturedAt: new Date(capturedAt),
    });

    const first = await snapshotAccessor.upsertLive(
      tenantA.space.id,
      row('first-frame', '2026-01-01T00:00:00Z'),
    );
    const second = await snapshotAccessor.upsertLive(
      tenantA.space.id,
      row('second-frame', '2026-01-01T00:01:00Z'),
    );
    if (!first || !second) {
      throw new Error('live snapshot upsert unexpectedly failed');
    }

    // Same row, new bytes: the live frame refreshes without growing the table.
    expect(second.id).toBe(first.id);
    expect(second.isLive).toBe(true);
    expect(
      await prisma.snapshot.count({ where: { cameraId: tenantA.camera.id } }),
    ).toBe(1);
    expect(
      await snapshotAccessor.findById(tenantA.space.id, first.id),
    ).toMatchObject({ byteSize: 'second-frame'.length });

    // Another space's camera id is not writable through this path either.
    expect(
      await snapshotAccessor.upsertLive(tenantB.space.id, {
        ...row('cross-tenant', '2026-01-01T00:02:00Z'),
      }),
    ).toBeNull();
  });

  it('resolves the latest snapshot per camera and records capture outcomes', async () => {
    const tenantA = await createTenant('freshness');
    const tenantB = await createTenant('freshness-other');
    const older = await snapshotAccessor.create(tenantA.space.id, {
      cameraId: tenantA.camera.id,
      data: Buffer.from('older'),
      mimeType: 'image/jpeg',
      byteSize: 5,
      sha256: 'c'.repeat(64),
      capturedAt: new Date('2026-01-01T00:00:00Z'),
    });
    const newer = await snapshotAccessor.create(tenantA.space.id, {
      cameraId: tenantA.camera.id,
      data: Buffer.from('newer'),
      mimeType: 'image/jpeg',
      byteSize: 5,
      sha256: 'd'.repeat(64),
      capturedAt: new Date('2026-01-02T00:00:00Z'),
    });
    if (!older || !newer) {
      throw new Error('snapshot fixture creation unexpectedly failed');
    }

    const latest = await snapshotAccessor.findLatestIdsByCameraIds(
      tenantA.space.id,
      [tenantA.camera.id, tenantB.camera.id],
    );
    expect(latest.get(tenantA.camera.id)).toBe(newer.id);
    // Space A asking about a Space B camera gets nothing, not the other
    // tenant's newest frame.
    expect(latest.has(tenantB.camera.id)).toBe(false);

    const capturedAt = new Date('2026-01-03T00:00:00Z');
    await cameraAccessor.recordCaptureOutcome(
      tenantA.space.id,
      tenantA.camera.id,
      { status: 'online', lastSnapshotAt: capturedAt },
    );
    expect(
      await cameraAccessor.findById(tenantA.space.id, tenantA.camera.id),
    ).toMatchObject({ status: 'online', lastSnapshotAt: capturedAt });

    // A late poll result must not write to a camera another request deleted.
    await cameraAccessor.softDelete(tenantA.space.id, tenantA.camera.id);
    await cameraAccessor.recordCaptureOutcome(
      tenantA.space.id,
      tenantA.camera.id,
      { status: 'offline' },
    );
    const deleted = await prisma.camera.findUnique({
      where: { id: tenantA.camera.id },
    });
    expect(deleted).toMatchObject({ status: 'online' });

    expect(
      await dvrAccessor.recordTestResult(tenantA.space.id, false),
    ).toMatchObject({ lastTestOk: false });
    expect(await dvrAccessor.findSpaceIdsWithDvr()).toEqual(
      expect.arrayContaining([tenantA.space.id, tenantB.space.id]),
    );
  });

  it('retains discovered configuration, marks missing channels unconfigured, and never revives a deleted camera', async () => {
    const tenant = await createTenant('discovery');
    const configured = await cameraAccessor.update(
      tenant.space.id,
      tenant.camera.id,
      {
        isConfigured: true,
        monitorMode: 'partial',
        alertType: 'suspicious',
      },
    );
    if (!configured) {
      throw new Error('camera configuration unexpectedly failed');
    }

    const reconciled = await dvrAccessor.reconcileDiscovery(tenant.space.id, [
      {
        externalId: tenant.camera.externalId,
        name: 'Renamed discovered camera',
        status: 'online',
      },
      { externalId: 'new-channel', name: 'New camera' },
    ]);
    const retained = reconciled.find(
      (camera) => camera.id === tenant.camera.id,
    );
    // The operator's name survives: discovery only supplies it when the
    // channel first appears, and refreshes the status from then on.
    expect(retained).toMatchObject({
      name: tenant.camera.name,
      monitorMode: 'partial',
      alertType: 'suspicious',
      isConfigured: true,
    });

    const afterMissing = await dvrAccessor.reconcileDiscovery(tenant.space.id, [
      {
        externalId: tenant.camera.externalId,
        name: 'Renamed discovered camera',
      },
    ]);
    expect(
      afterMissing.find((camera) => camera.externalId === 'new-channel'),
    ).toMatchObject({
      isConfigured: false,
    });

    expect(
      await cameraAccessor.softDelete(tenant.space.id, tenant.camera.id),
    ).toBe(true);
    await dvrAccessor.reconcileDiscovery(tenant.space.id, [
      { externalId: tenant.camera.externalId, name: 'Attempted restore' },
    ]);
    const deleted = await prisma.camera.findUnique({
      where: {
        dvrId_externalId: {
          dvrId: tenant.dvr.id,
          externalId: tenant.camera.externalId,
        },
      },
    });
    expect(deleted?.deletedAt).not.toBeNull();
    expect(
      await cameraAccessor.findById(tenant.space.id, tenant.camera.id),
    ).toBeNull();
  });

  it('encrypts DVR passwords and hashes tokens and invitation values before storage', async () => {
    const tenant = await createTenant('credentials');
    const credentials = await dvrAccessor.findCredentialsBySpaceId(
      tenant.space.id,
    );
    expect(credentials?.password).toBe('credentials-password');
    const storedDvr = await prisma.dvr.findUnique({
      where: { id: tenant.dvr.id },
    });
    expect(storedDvr?.passwordEncrypted).not.toContain('credentials-password');

    const refreshToken = 'raw-refresh-token';
    await authTokenAccessor.create({
      userId: tenant.user.id,
      purpose: 'refresh',
      token: refreshToken,
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(
      await authTokenAccessor.findUsableByToken('refresh', refreshToken),
    ).toMatchObject({ userId: tenant.user.id });
    expect(await authTokenAccessor.revoke('refresh', refreshToken)).toBe(true);
    expect(
      await authTokenAccessor.findUsableByToken('refresh', refreshToken),
    ).toBeNull();
    const storedToken = await prisma.authToken.findFirst({
      where: { userId: tenant.user.id },
    });
    expect(storedToken?.tokenHash).not.toBe(refreshToken);

    const invitationToken = 'raw-invitation-token';
    const invitation = await invitationAccessor.create({
      spaceId: tenant.space.id,
      email: 'invitee@example.com',
      token: invitationToken,
      invitedByUserId: tenant.user.id,
      expiresAt: new Date(Date.now() + 60_000),
      role: 'collaborator',
      menuAccess: ['home'],
      cameraIds: [],
    });
    expect(
      await invitationAccessor.findPendingByToken(invitationToken),
    ).toMatchObject({
      id: invitation.id,
    });
    expect(await invitationAccessor.revoke(invitation.id)).toBe(true);
    expect(
      await invitationAccessor.findPendingByToken(invitationToken),
    ).toBeNull();

    const consumableToken = 'raw-password-reset-token';
    await authTokenAccessor.create({
      userId: tenant.user.id,
      purpose: 'password_reset',
      token: consumableToken,
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(
      await authTokenAccessor.consume('password_reset', consumableToken),
    ).toBe(true);
    expect(
      await authTokenAccessor.findUsableByToken(
        'password_reset',
        consumableToken,
      ),
    ).toBeNull();

    const rotatingToken = 'raw-rotating-refresh-token';
    await authTokenAccessor.create({
      userId: tenant.user.id,
      purpose: 'refresh',
      token: rotatingToken,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const rotated = await authTokenAccessor.rotateRefresh(rotatingToken, {
      userId: tenant.user.id,
      token: 'raw-rotated-refresh-token',
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(rotated?.rotatedFromId).toBeDefined();
    expect(
      await authTokenAccessor.findUsableByToken('refresh', rotatingToken),
    ).toBeNull();

    const firstIdentity = await faceIdentityAccessor.register(
      tenant.user.id,
      'raw-face-token-a',
    );
    const secondIdentity = await faceIdentityAccessor.register(
      tenant.user.id,
      'raw-face-token-b',
    );
    expect(
      await faceIdentityAccessor.findActiveByToken('raw-face-token-a'),
    ).toBeNull();
    expect(
      await faceIdentityAccessor.findActiveByToken('raw-face-token-b'),
    ).toMatchObject({
      id: secondIdentity.id,
    });
    const revokedIdentity = await prisma.userFaceIdentity.findUnique({
      where: { id: firstIdentity.id },
    });
    expect(revokedIdentity?.isActive).toBe(false);
  });

  it('scopes alert event writes to the event space', async () => {
    const tenantA = await createTenant('events-alpha');
    const tenantB = await createTenant('events-bravo');
    await expect(
      alertEventAccessor.create(tenantA.space.id, {
        cameraId: tenantB.camera.id,
        cameraLabelSnapshot: tenantB.camera.name,
        alertType: 'intruder',
        detectedAt: new Date(),
      }),
    ).resolves.toBeNull();
  });

  it('lists a camera markers inside the half-open range, oldest first, never crossing spaces', async () => {
    const tenantA = await createTenant('markers-alpha');
    const tenantB = await createTenant('markers-bravo');
    const at = (iso: string, alertType: 'intruder' | 'suspicious') =>
      alertEventAccessor.create(tenantA.space.id, {
        cameraId: tenantA.camera.id,
        cameraLabelSnapshot: 'cam',
        alertType,
        detectedAt: new Date(iso),
      });
    const late = await at('2026-08-01T12:00:00.000Z', 'suspicious');
    const early = await at('2026-08-01T03:00:00.000Z', 'intruder');
    await at('2026-08-01T02:59:59.000Z', 'intruder'); // before the range
    await at('2026-08-02T03:00:00.000Z', 'intruder'); // `to` is exclusive
    await alertEventAccessor.create(tenantB.space.id, {
      cameraId: tenantB.camera.id,
      cameraLabelSnapshot: 'other',
      alertType: 'intruder',
      detectedAt: new Date('2026-08-01T05:00:00.000Z'),
    });

    const markers = await alertEventAccessor.listMarkers(
      tenantA.space.id,
      tenantA.camera.id,
      new Date('2026-08-01T03:00:00.000Z'),
      new Date('2026-08-02T03:00:00.000Z'),
    );

    expect(markers.map((marker) => marker.id)).toEqual([early?.id, late?.id]);
    expect(markers[0]).toMatchObject({ alertType: 'intruder' });
  });

  it('pages history by keyset without skipping or repeating events that share an instant', async () => {
    const tenant = await createTenant('history');
    // One detection frame writes an event per entered area, all with the same
    // `detectedAt` — the case a timestamp-only cursor gets wrong.
    const detectedAt = new Date('2026-08-01T10:00:00.000Z');
    for (let index = 0; index < 3; index += 1) {
      const created = await alertEventAccessor.create(tenant.space.id, {
        cameraId: tenant.camera.id,
        cameraLabelSnapshot: `${tenant.camera.name} #${index}`,
        alertType: 'intruder',
        detectedAt,
      });
      if (!created) {
        throw new Error('fixture event creation unexpectedly failed');
      }
    }

    const firstPage = await alertEventAccessor.query(tenant.space.id, {
      take: 2,
    });
    const secondPage = await alertEventAccessor.query(tenant.space.id, {
      take: 2,
      cursor: {
        detectedAt: firstPage[1].detectedAt,
        id: firstPage[1].id,
      },
    });

    expect(firstPage).toHaveLength(2);
    expect(secondPage).toHaveLength(1);
    expect(
      new Set([...firstPage, ...secondPage].map((event) => event.id)).size,
    ).toBe(3);
  });

  it('filters history by alert type and date lower bound, and never crosses spaces', async () => {
    const tenantA = await createTenant('filter-alpha');
    const tenantB = await createTenant('filter-bravo');
    const old = await alertEventAccessor.create(tenantA.space.id, {
      cameraId: tenantA.camera.id,
      cameraLabelSnapshot: 'old suspicious',
      alertType: 'suspicious',
      detectedAt: new Date('2026-07-01T00:00:00.000Z'),
    });
    const recent = await alertEventAccessor.create(tenantA.space.id, {
      cameraId: tenantA.camera.id,
      cameraLabelSnapshot: 'recent intruder',
      alertType: 'intruder',
      detectedAt: new Date('2026-08-01T00:00:00.000Z'),
    });
    await alertEventAccessor.create(tenantB.space.id, {
      cameraId: tenantB.camera.id,
      cameraLabelSnapshot: 'other space',
      alertType: 'intruder',
      detectedAt: new Date('2026-08-02T00:00:00.000Z'),
    });
    if (!old || !recent) {
      throw new Error('fixture event creation unexpectedly failed');
    }

    await expect(
      alertEventAccessor.query(tenantA.space.id, { take: 10 }),
    ).resolves.toHaveLength(2);
    await expect(
      alertEventAccessor.query(tenantA.space.id, {
        take: 10,
        alertType: 'intruder',
      }),
    ).resolves.toEqual([expect.objectContaining({ id: recent.id })]);
    await expect(
      alertEventAccessor.query(tenantA.space.id, {
        take: 10,
        from: new Date('2026-07-15T00:00:00.000Z'),
      }),
    ).resolves.toEqual([expect.objectContaining({ id: recent.id })]);
    await expect(
      alertEventAccessor.findById(tenantB.space.id, recent.id),
    ).resolves.toBeNull();
  });

  it('keeps an event readable with its own label after its camera and zone are logically deleted', async () => {
    const tenant = await createTenant('history-soft-delete');
    const zone = await zoneAccessor.create(tenant.space.id, {
      cameraId: tenant.camera.id,
      x: '0',
      y: '0',
      width: '50',
      height: '50',
      alertType: 'suspicious',
    });
    if (!zone) {
      throw new Error('fixture zone creation unexpectedly failed');
    }
    const event = await alertEventAccessor.create(tenant.space.id, {
      cameraId: tenant.camera.id,
      zoneId: zone.id,
      cameraLabelSnapshot: 'Gate camera – Front',
      alertType: 'suspicious',
      detectedAt: new Date('2026-08-01T00:00:00.000Z'),
    });
    if (!event) {
      throw new Error('fixture event creation unexpectedly failed');
    }

    await zoneAccessor.softDelete(tenant.space.id, zone.id);
    await cameraAccessor.softDelete(tenant.space.id, tenant.camera.id);

    await expect(
      alertEventAccessor.findById(tenant.space.id, event.id),
    ).resolves.toMatchObject({
      cameraId: tenant.camera.id,
      zoneId: zone.id,
      cameraLabelSnapshot: 'Gate camera – Front',
      alertType: 'suspicious',
    });
  });

  it('fans one event out across channels and recipients, and refuses foreign ones', async () => {
    const tenantA = await createTenant('delivery-alpha');
    const tenantB = await createTenant('delivery-bravo');
    const event = await alertEventAccessor.create(tenantA.space.id, {
      cameraId: tenantA.camera.id,
      cameraLabelSnapshot: tenantA.camera.name,
      alertType: 'intruder',
      detectedAt: new Date('2026-08-01T00:00:00.000Z'),
    });
    if (!event) {
      throw new Error('fixture event creation unexpectedly failed');
    }

    const written = await deliveryAccessor.createManyForEvent(
      tenantA.space.id,
      event.id,
      [
        {
          channel: 'email',
          recipientUserId: tenantA.user.id,
          correlationId: 'correlation-email',
        },
        {
          channel: 'whatsapp',
          recipientUserId: tenantA.user.id,
          correlationId: 'correlation-whatsapp',
        },
        {
          channel: 'email',
          recipientUserId: tenantB.user.id,
          correlationId: 'correlation-foreign',
        },
      ],
    );

    expect(written).toBe(2);
    const deliveries = await deliveryAccessor.findByEventId(
      tenantA.space.id,
      event.id,
    );
    expect(deliveries.map((delivery) => delivery.channel).sort()).toEqual([
      'email',
      'whatsapp',
    ]);
    expect(deliveries.every((delivery) => delivery.status === 'pending')).toBe(
      true,
    );
    // The event itself is in Space A, so Space B cannot list its attempts.
    await expect(
      deliveryAccessor.findByEventId(tenantB.space.id, event.id),
    ).resolves.toEqual([]);
    // Nor address a delivery to Space A's event at all.
    await expect(
      deliveryAccessor.createManyForEvent(tenantB.space.id, event.id, [
        {
          channel: 'email',
          recipientUserId: tenantB.user.id,
          correlationId: 'correlation-cross-space',
        },
      ]),
    ).resolves.toBe(0);
  });

  it('acknowledges an event from one inbound callback and ignores every repeat', async () => {
    const tenant = await createTenant('inbound');
    const event = await alertEventAccessor.create(tenant.space.id, {
      cameraId: tenant.camera.id,
      cameraLabelSnapshot: tenant.camera.name,
      alertType: 'intruder',
      detectedAt: new Date('2026-08-01T00:00:00.000Z'),
    });
    if (!event) {
      throw new Error('fixture event creation unexpectedly failed');
    }
    await deliveryAccessor.createManyForEvent(tenant.space.id, event.id, [
      {
        channel: 'email',
        recipientUserId: tenant.user.id,
        correlationId: 'correlation-inbound',
      },
    ]);

    const first = await deliveryAccessor.consumeInbound({
      correlationId: 'correlation-inbound',
    });
    const repeat = await deliveryAccessor.consumeInbound({
      correlationId: 'correlation-inbound',
    });
    const unknown = await deliveryAccessor.consumeInbound({
      correlationId: 'never-issued',
    });

    expect(first).toMatchObject({
      eventId: event.id,
      acknowledgedByUserId: tenant.user.id,
    });
    expect(repeat).toBeNull();
    expect(unknown).toBeNull();

    const [delivery] = await deliveryAccessor.findByEventId(
      tenant.space.id,
      event.id,
    );
    expect(delivery).toMatchObject({ status: 'delivered' });
    expect(delivery.inboundReceivedAt).not.toBeNull();
    const acknowledged = await alertEventAccessor.findById(
      tenant.space.id,
      event.id,
    );
    expect(acknowledged).toMatchObject({
      acknowledgedByUserId: tenant.user.id,
    });
    expect(acknowledged?.acknowledgedAt).toEqual(delivery.inboundReceivedAt);
  });

  it('marks a pending delivery sent and stamps the sent time and provider id', async () => {
    const tenant = await createTenant('mark-sent');
    const event = await alertEventAccessor.create(tenant.space.id, {
      cameraId: tenant.camera.id,
      cameraLabelSnapshot: tenant.camera.name,
      alertType: 'intruder',
      detectedAt: new Date('2026-08-01T00:00:00.000Z'),
    });
    if (!event) {
      throw new Error('fixture event creation unexpectedly failed');
    }
    await deliveryAccessor.createManyForEvent(tenant.space.id, event.id, [
      {
        channel: 'email',
        recipientUserId: tenant.user.id,
        correlationId: 'correlation-mark-sent',
      },
    ]);
    const [delivery] = await deliveryAccessor.findByEventId(
      tenant.space.id,
      event.id,
    );

    const result = await deliveryAccessor.markSent(
      delivery.id,
      'provider-message-1',
    );

    expect(result).toBe(true);
    const updated = await prisma.eventDelivery.findUnique({
      where: { id: delivery.id },
    });
    expect(updated).toMatchObject({
      status: 'sent',
      providerMessageId: 'provider-message-1',
    });
    expect(updated?.sentAt).not.toBeNull();
  });

  it('leaves an already-sent delivery unchanged on a second markSent call', async () => {
    const tenant = await createTenant('mark-sent-twice');
    const event = await alertEventAccessor.create(tenant.space.id, {
      cameraId: tenant.camera.id,
      cameraLabelSnapshot: tenant.camera.name,
      alertType: 'intruder',
      detectedAt: new Date('2026-08-01T00:00:00.000Z'),
    });
    if (!event) {
      throw new Error('fixture event creation unexpectedly failed');
    }
    await deliveryAccessor.createManyForEvent(tenant.space.id, event.id, [
      {
        channel: 'email',
        recipientUserId: tenant.user.id,
        correlationId: 'correlation-mark-sent-twice',
      },
    ]);
    const [delivery] = await deliveryAccessor.findByEventId(
      tenant.space.id,
      event.id,
    );
    expect(
      await deliveryAccessor.markSent(delivery.id, 'provider-message-1'),
    ).toBe(true);

    const second = await deliveryAccessor.markSent(
      delivery.id,
      'provider-message-2',
    );

    expect(second).toBe(false);
    const updated = await prisma.eventDelivery.findUnique({
      where: { id: delivery.id },
    });
    expect(updated).toMatchObject({
      status: 'sent',
      providerMessageId: 'provider-message-1',
    });
  });

  it('keeps an inbound acknowledgement when a failure report arrives afterward', async () => {
    const tenant = await createTenant('mark-failed-after-ack');
    const event = await alertEventAccessor.create(tenant.space.id, {
      cameraId: tenant.camera.id,
      cameraLabelSnapshot: tenant.camera.name,
      alertType: 'intruder',
      detectedAt: new Date('2026-08-01T00:00:00.000Z'),
    });
    if (!event) {
      throw new Error('fixture event creation unexpectedly failed');
    }
    await deliveryAccessor.createManyForEvent(tenant.space.id, event.id, [
      {
        channel: 'email',
        recipientUserId: tenant.user.id,
        correlationId: 'correlation-mark-failed-after-ack',
      },
    ]);
    const [delivery] = await deliveryAccessor.findByEventId(
      tenant.space.id,
      event.id,
    );
    await deliveryAccessor.consumeInbound({
      correlationId: 'correlation-mark-failed-after-ack',
    });

    const result = await deliveryAccessor.markFailed(
      delivery.id,
      'relay refused',
    );

    expect(result).toBe(false);
    const updated = await prisma.eventDelivery.findUnique({
      where: { id: delivery.id },
    });
    expect(updated).toMatchObject({ status: 'delivered', error: null });
  });

  async function addMember(
    spaceId: string,
    email: string,
    role: 'admin' | 'collaborator' | 'guest',
    cameraIds: string[],
    receiveAlerts = true,
  ) {
    const user = await prisma.user.create({
      data: {
        email,
        passwordHash: 'bcrypt-hash',
        firstName: 'M',
        lastName: 'User',
        phone: '+10000000000',
      },
    });
    await prisma.spaceMember.create({
      data: {
        spaceId,
        userId: user.id,
        role,
        menuAccess: DEFAULT_MENU_ACCESS[role],
        cameraIds,
        receiveAlerts,
      },
    });
    return user;
  }

  it('sends an alert only to non-guests and to guests that hold the camera', async () => {
    const tenant = await createTenant('recipients');
    const withCamera = await addMember(
      tenant.space.id,
      'guest-with@example.com',
      'guest',
      [tenant.camera.id],
    );
    await addMember(tenant.space.id, 'guest-without@example.com', 'guest', []);
    await addMember(
      tenant.space.id,
      'guest-muted@example.com',
      'guest',
      [tenant.camera.id],
      false,
    );

    const forCamera = await spaceMemberAccessor.findActiveRecipients(
      tenant.space.id,
      tenant.camera.id,
    );
    expect(forCamera.map((r) => r.userId).sort()).toEqual(
      [tenant.user.id, withCamera.id].sort(),
    );

    const noCamera = await spaceMemberAccessor.findActiveRecipients(
      tenant.space.id,
      null,
    );
    expect(noCamera.map((r) => r.userId)).toEqual([tenant.user.id]);
  });

  it('removes a membership and clears last_space_id only when it pointed at that space', async () => {
    const tenant = await createTenant('removal');
    const other = await createTenant('removal-other');
    const pointing = await addMember(
      tenant.space.id,
      'pointing@example.com',
      'collaborator',
      [],
    );
    const elsewhere = await addMember(
      tenant.space.id,
      'elsewhere@example.com',
      'collaborator',
      [],
    );
    await prisma.user.update({
      where: { id: pointing.id },
      data: { lastSpaceId: tenant.space.id },
    });
    await prisma.user.update({
      where: { id: elsewhere.id },
      data: { lastSpaceId: other.space.id },
    });

    await spaceMemberAccessor.remove(tenant.space.id, pointing.id);
    await spaceMemberAccessor.remove(tenant.space.id, elsewhere.id);

    await expect(
      spaceMemberAccessor.findBySpaceAndUser(tenant.space.id, pointing.id),
    ).resolves.toBeNull();
    const [a, b] = await Promise.all([
      prisma.user.findUniqueOrThrow({ where: { id: pointing.id } }),
      prisma.user.findUniqueOrThrow({ where: { id: elsewhere.id } }),
    ]);
    expect(a.lastSpaceId).toBeNull();
    expect(b.lastSpaceId).toBe(other.space.id);
  });

  it('narrows the camera list to the given ids, and to nothing for an empty list', async () => {
    const tenant = await createTenant('camera-scope');

    await expect(
      cameraAccessor.findAll(tenant.space.id, [tenant.camera.id]),
    ).resolves.toHaveLength(1);
    await expect(
      cameraAccessor.findAll(tenant.space.id, []),
    ).resolves.toHaveLength(0);
    await expect(cameraAccessor.findAll(tenant.space.id)).resolves.toHaveLength(
      1,
    );
  });

  it('scopes event history and lookup to the given cameras', async () => {
    const tenant = await createTenant('event-scope');
    const event = await alertEventAccessor.create(tenant.space.id, {
      cameraId: tenant.camera.id,
      cameraLabelSnapshot: 'scoped',
      alertType: 'intruder',
      detectedAt: new Date(),
    });
    if (!event) throw new Error('fixture event creation unexpectedly failed');

    await expect(
      alertEventAccessor.query(tenant.space.id, { take: 10, cameraIds: [] }),
    ).resolves.toEqual([]);
    await expect(
      alertEventAccessor.query(tenant.space.id, {
        take: 10,
        cameraIds: [tenant.camera.id],
      }),
    ).resolves.toHaveLength(1);
    await expect(
      alertEventAccessor.findById(tenant.space.id, event.id, ['other']),
    ).resolves.toBeNull();
    await expect(
      alertEventAccessor.findById(tenant.space.id, event.id, [
        tenant.camera.id,
      ]),
    ).resolves.not.toBeNull();
  });
});
