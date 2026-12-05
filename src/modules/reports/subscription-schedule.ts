import type { Frequency } from './report-types';

// Spec 0041, AC-36: when a subscription sends and what it covers. Philippine time (UTC+8, no
// daylight saving). Pure, so the calendar rules are tested alone.

const OFFSET_MS = 8 * 3_600_000;

/** The Manila calendar day of an instant, as [year, month, day]. */
function manilaParts(at: Date): [number, number, number] {
  const wall = new Date(at.getTime() + OFFSET_MS);
  return [wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate()];
}

/** The instant of `hour`:00 in Manila on a calendar day (days and months may overflow). */
function at(y: number, m: number, d: number, hour = 0): Date {
  return new Date(Date.UTC(y, m, d, hour) - OFFSET_MS);
}

/** The slot of the cadence step `k` steps from the one holding `now`'s day. */
function slot(frequency: Frequency, hour: number, now: Date, k: number): Date {
  const [y, m, d] = manilaParts(now);
  switch (frequency) {
    case 'DAILY':
      return at(y, m, d + k, hour);
    case 'WEEKLY': {
      const monday = d - ((new Date(Date.UTC(y, m, d)).getUTCDay() + 6) % 7);
      return at(y, m, monday + 7 * k, hour);
    }
    case 'MONTHLY':
      return at(y, m + k, 1, hour);
    case 'YEARLY':
      return at(y + k, 0, 1, hour);
  }
}

/** The first slot strictly after `now`. */
export function nextSlot(frequency: Frequency, hour: number, now: Date): Date {
  const current = slot(frequency, hour, now, 0);
  return current > now ? current : slot(frequency, hour, now, 1);
}

/**
 * What a send at `now` covers: the cadence period before the latest slot that has passed, so
 * after downtime only the latest missed period is sent. Daily reports are snapshots; their
 * period is the slot's own day, which only serves the once per period guard.
 */
export function coveredPeriod(
  frequency: Frequency,
  hour: number,
  now: Date,
): { from: Date; to: Date } {
  const current = slot(frequency, hour, now, 0);
  const latest = current <= now ? current : slot(frequency, hour, now, -1);
  const [y, m, d] = manilaParts(latest);
  switch (frequency) {
    case 'DAILY':
      return { from: at(y, m, d), to: at(y, m, d + 1) };
    case 'WEEKLY':
      return { from: at(y, m, d - 7), to: at(y, m, d) };
    case 'MONTHLY':
      return { from: at(y, m - 1, 1), to: at(y, m, 1) };
    case 'YEARLY':
      return { from: at(y - 1, 0, 1), to: at(y, 0, 1) };
  }
}

export const COVERS: Record<Frequency, string | null> = {
  DAILY: null,
  WEEKLY: 'Covers the previous week',
  MONTHLY: 'Covers the previous month',
  YEARLY: 'Covers the previous year',
};
