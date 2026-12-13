import {
  dayBounds,
  fromRecorderTime,
  toRecorderCompactTime,
  toRecorderTime,
} from './recorder-time';

const MONTEVIDEO = 'America/Montevideo'; // UTC-3, no DST since 2015
const MADRID = 'Europe/Madrid'; // UTC+1 winter, UTC+2 summer

describe('recorder-time', () => {
  describe('America/Montevideo (no DST)', () => {
    it('formats an instant as recorder-local wall time with a Z', () => {
      const instant = new Date('2026-12-12T13:50:00Z');
      expect(toRecorderTime(instant, MONTEVIDEO)).toBe('2026-12-12T10:50:00Z');
      expect(toRecorderCompactTime(instant, MONTEVIDEO)).toBe(
        '20261212T105000Z',
      );
    });

    it('reads the recorder Z as local time, not UTC', () => {
      expect(
        fromRecorderTime('2026-12-12T10:50:00Z', MONTEVIDEO)?.toISOString(),
      ).toBe('2026-12-12T13:50:00.000Z');
    });

    it('round-trips across midnight', () => {
      const instant = new Date('2026-12-13T02:30:15Z');
      const text = toRecorderTime(instant, MONTEVIDEO);
      expect(text).toBe('2026-12-12T23:30:15Z');
      expect(fromRecorderTime(text, MONTEVIDEO)).toEqual(instant);
    });

    it('bounds a day at local midnights', () => {
      const { start, end } = dayBounds('2026-12-12', MONTEVIDEO);
      expect(start.toISOString()).toBe('2026-12-12T03:00:00.000Z');
      expect(end.toISOString()).toBe('2026-12-13T03:00:00.000Z');
    });
  });

  describe('Europe/Madrid (DST)', () => {
    it('applies the winter and summer offsets', () => {
      expect(
        fromRecorderTime('2026-01-15T10:00:00Z', MADRID)?.toISOString(),
      ).toBe('2026-01-15T09:00:00.000Z');
      expect(
        fromRecorderTime('2026-07-15T10:00:00Z', MADRID)?.toISOString(),
      ).toBe('2026-07-15T08:00:00.000Z');
      expect(toRecorderTime(new Date('2026-07-15T08:00:00Z'), MADRID)).toBe(
        '2026-07-15T10:00:00Z',
      );
    });

    it('bounds the 23 hour spring-forward day (2026-03-29)', () => {
      const { start, end } = dayBounds('2026-03-29', MADRID);
      expect(start.toISOString()).toBe('2026-03-28T23:00:00.000Z');
      expect(end.toISOString()).toBe('2026-03-29T22:00:00.000Z');
      expect((end.getTime() - start.getTime()) / 3_600_000).toBe(23);
    });

    it('bounds the 25 hour fall-back day (2026-10-25)', () => {
      const { start, end } = dayBounds('2026-10-25', MADRID);
      expect((end.getTime() - start.getTime()) / 3_600_000).toBe(25);
    });
  });

  it('refuses a malformed recorder time', () => {
    expect(fromRecorderTime('yesterday', MONTEVIDEO)).toBeUndefined();
  });
});
