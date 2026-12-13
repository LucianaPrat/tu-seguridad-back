/**
 * The recorder's clock, measured 2026-12-12: every time it prints or accepts
 * carries a `Z`, and every one of them is **recorder-local wall time**. A block
 * reported as `10:50:00Z` starts on a frame whose burned-in clock reads
 * `10:49:59`, in a recorder sitting at UTC-3. Treating the `Z` as UTC would
 * shift every segment on the timeline by the zone offset.
 *
 * So the conversion is: format an instant as wall time in `Dvr.timezone` and
 * glue a `Z` on for requests, and read the answers as wall time in that zone.
 * Pure functions over `Intl`, no dependency — same approach as
 * `member-activity.service.ts`.
 */

interface WallParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** `Intl.DateTimeFormat` construction is slow; one per zone is plenty. */
function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timezone, formatter);
  }
  return formatter;
}

/** The wall clock of `instant` in `timezone`. */
function wallParts(instant: Date, timezone: string): WallParts {
  const parts: Record<string, number> = {};
  for (const part of formatterFor(timezone).formatToParts(instant)) {
    if (part.type !== 'literal') {
      parts[part.type] = Number(part.value);
    }
  }
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second,
  };
}

const asUtcMs = (p: WallParts): number =>
  Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);

/**
 * The instant at which `timezone`'s wall clock reads `parts`.
 *
 * Two passes of "guess, measure the offset there, correct": the first guess
 * treats the wall time as UTC, the second applies the offset found at that
 * guess, and a third read settles the case where the correction crossed a DST
 * boundary. A wall time that does not exist (spring-forward gap) lands just
 * after the gap; an ambiguous one (fall-back) resolves to one of its two
 * instants. A recorder that records through a transition makes either choice
 * a one-hour question the product does not ask.
 */
function wallToInstant(parts: WallParts, timezone: string): Date {
  const wanted = asUtcMs(parts);
  let instant = wanted;
  for (let pass = 0; pass < 3; pass += 1) {
    const offset = asUtcMs(wallParts(new Date(instant), timezone)) - instant;
    const next = wanted - offset;
    if (next === instant) {
      break;
    }
    instant = next;
  }
  return new Date(instant);
}

const pad = (value: number, width = 2) => String(value).padStart(width, '0');

/** `2026-12-12T10:50:00Z`, the recorder's request format, wall time in `timezone`. */
export function toRecorderTime(instant: Date, timezone: string): string {
  const p = wallParts(instant, timezone);
  return (
    `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}` +
    `T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}Z`
  );
}

/** `20261212T105000Z`, the RTSP `starttime`/`endtime` format. */
export function toRecorderCompactTime(instant: Date, timezone: string): string {
  const p = wallParts(instant, timezone);
  return (
    `${pad(p.year, 4)}${pad(p.month)}${pad(p.day)}` +
    `T${pad(p.hour)}${pad(p.minute)}${pad(p.second)}Z`
  );
}

const RECORDER_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/;

/**
 * Reads a time the recorder printed, treating its `Z` as the fiction it is.
 * Undefined for anything that is not that shape, so a garbled answer drops a
 * segment instead of poisoning the timeline with an `Invalid Date`.
 */
export function fromRecorderTime(
  text: string,
  timezone: string,
): Date | undefined {
  const m = RECORDER_TIME.exec(text.trim());
  if (!m) {
    return undefined;
  }
  const [year, month, day, hour, minute, second] = m.slice(1).map(Number);
  return wallToInstant({ year, month, day, hour, minute, second }, timezone);
}

/**
 * `[start, end)` of a calendar day (`YYYY-MM-DD`) in `timezone`. The end is the
 * next midnight rather than start + 24 h, so a 23 or 25 hour DST day is
 * bounded correctly.
 */
export function dayBounds(
  day: string,
  timezone: string,
): { start: Date; end: Date } {
  const [year, month, date] = day.split('-').map(Number);
  const midnight = (offset: number) => {
    // Date.UTC normalises day overflow (31 + 1), which is the whole point.
    const d = new Date(Date.UTC(year, month - 1, date + offset));
    return wallToInstant(
      {
        year: d.getUTCFullYear(),
        month: d.getUTCMonth() + 1,
        day: d.getUTCDate(),
        hour: 0,
        minute: 0,
        second: 0,
      },
      timezone,
    );
  };
  return { start: midnight(0), end: midnight(1) };
}
