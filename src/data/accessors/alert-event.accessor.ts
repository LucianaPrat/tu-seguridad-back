import { Injectable } from '@nestjs/common';
import { AlertChannel, AlertEvent, AlertType, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Where the previous page stopped, as the tuple the history index is ordered
 * by. `id` is not decoration: one detection frame writes an event per entered
 * area with the identical `detectedAt`, so a timestamp-only cursor would skip
 * or repeat the siblings.
 */
export interface AlertEventCursor {
  detectedAt: Date;
  id: string;
}

/**
 * An `AlertEvent` row plus the channel of each delivery planned for it — the
 * list route and the single-event route both need this to render which
 * channels an alert went out on without an N+1 call to the deliveries route.
 */
export type AlertEventWithChannels = AlertEvent & {
  deliveries: { channel: AlertChannel }[];
};

export interface AlertEventQuery {
  alertType?: AlertType;
  /** Inclusive lower bound; the UI filters history forward from a date. */
  from?: Date;
  take: number;
  /** Guest scope; undefined = every camera. */
  cameraIds?: string[];
  cursor?: AlertEventCursor;
}

export type CreateAlertEventInput = Omit<
  Prisma.AlertEventUncheckedCreateInput,
  'spaceId'
>;

/** What the recordings timeline needs of an event: where to put the marker and how to colour it. */
export interface AlertEventMarker {
  id: string;
  alertType: AlertType;
  detectedAt: Date;
}

@Injectable()
export class AlertEventAccessorService {
  constructor(private readonly prisma: PrismaService) {}

  async create(
    spaceId: string,
    data: CreateAlertEventInput,
  ): Promise<AlertEvent | null> {
    const [camera, zone, snapshot] = await Promise.all([
      data.cameraId
        ? this.prisma.camera.findFirst({
            where: { id: data.cameraId, dvr: { spaceId } },
            select: { id: true },
          })
        : Promise.resolve(null),
      data.zoneId
        ? this.prisma.monitorZone.findFirst({
            where: { id: data.zoneId, camera: { dvr: { spaceId } } },
            select: { id: true },
          })
        : Promise.resolve(null),
      data.snapshotId
        ? this.prisma.snapshot.findFirst({
            where: { id: data.snapshotId, camera: { dvr: { spaceId } } },
            select: { id: true },
          })
        : Promise.resolve(null),
    ]);
    if (
      (data.cameraId && !camera) ||
      (data.zoneId && !zone) ||
      (data.snapshotId && !snapshot)
    ) {
      return null;
    }
    return this.prisma.alertEvent.create({ data: { ...data, spaceId } });
  }

  findById(
    spaceId: string,
    eventId: string,
    cameraIds?: string[],
  ): Promise<AlertEventWithChannels | null> {
    return this.prisma.alertEvent.findFirst({
      where: {
        id: eventId,
        spaceId,
        ...(cameraIds ? { cameraId: { in: cameraIds } } : {}),
      },
      include: { deliveries: { select: { channel: true } } },
    });
  }

  /**
   * One page of history, newest first, over the
   * `(space_id, detected_at DESC)` and `(space_id, alert_type, detected_at DESC)`
   * indexes. Keyset rather than `skip`: the table is the highest-volume one in
   * the schema, and an offset both scans what it discards and shifts under a
   * reader while new alerts arrive at the head.
   */
  query(
    spaceId: string,
    query: AlertEventQuery,
  ): Promise<AlertEventWithChannels[]> {
    const where: Prisma.AlertEventWhereInput = { spaceId };
    if (query.alertType) {
      where.alertType = query.alertType;
    }
    if (query.cameraIds) {
      where.cameraId = { in: query.cameraIds };
    }
    if (query.from) {
      where.detectedAt = { gte: query.from };
    }
    if (query.cursor) {
      // Prisma has no row-value comparison, so the tuple predicate is spelled
      // out: strictly older, or the same instant with a lower id.
      where.OR = [
        { detectedAt: { lt: query.cursor.detectedAt } },
        { detectedAt: query.cursor.detectedAt, id: { lt: query.cursor.id } },
      ];
    }
    return this.prisma.alertEvent.findMany({
      where,
      orderBy: [{ detectedAt: 'desc' }, { id: 'desc' }],
      take: query.take,
      include: { deliveries: { select: { channel: true } } },
    });
  }

  /**
   * One camera's events in `[from, to)`, oldest first, for the recordings
   * timeline. `detectedAt` is when the event happened (`createdAt` is when the
   * row was written, which lags a retried delivery). Unpaged: a camera's alerts
   * in one day are a handful, and the timeline needs all of them.
   */
  listMarkers(
    spaceId: string,
    cameraId: string,
    from: Date,
    to: Date,
  ): Promise<AlertEventMarker[]> {
    return this.prisma.alertEvent.findMany({
      where: { spaceId, cameraId, detectedAt: { gte: from, lt: to } },
      orderBy: [{ detectedAt: 'asc' }, { id: 'asc' }],
      select: { id: true, alertType: true, detectedAt: true },
    });
  }
}
