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

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/**
 * Spec 0041, subscription email subject: the period in words, Manila time. A day reads
 * "Fri 5 Dec", a week "29 Nov to 5 Dec", a month "Nov 2026", a year "2026". A snapshot report has
 * no period, so it reads as the day it was sent.
 */
export function periodLabel(
  frequency: Frequency,
  period: { from: Date; to: Date } | null,
  now: Date,
): string {
  const day = (d: Date) => {
    const [y, m, dd] = manilaParts(d);
    return {
      y,
      m,
      dd,
      wd: WEEKDAYS[new Date(Date.UTC(y, m, dd)).getUTCDay()],
    };
  };
  if (!period) {
    const d = day(now);
    return `${d.wd} ${d.dd} ${MONTHS[d.m]}`;
  }
  const from = day(period.from);
  const last = day(new Date(period.to.getTime() - 24 * 60 * 60 * 1000));
  switch (frequency) {
    case 'DAILY':
      return `${from.wd} ${from.dd} ${MONTHS[from.m]}`;
    case 'WEEKLY':
      return `${from.dd} ${MONTHS[from.m]} to ${last.dd} ${MONTHS[last.m]}`;
    case 'MONTHLY':
      return `${MONTHS[from.m]} ${from.y}`;
    case 'YEARLY':
      return `${from.y}`;
  }
}

export const COVERS: Record<Frequency, string | null> = {
  DAILY: null,
  WEEKLY: 'Covers the previous week',
  MONTHLY: 'Covers the previous month',
  YEARLY: 'Covers the previous year',
};

/**
 * What a send covers, in words, or null for a snapshot report (no date basis: Overdue tickets,
 * Active repairs): a weekly or monthly send of one is the list as of the send, not a past period.
 */
export function coversFor(
  dateBasis: string,
  frequency: Frequency,
): string | null {
  return dateBasis === 'none' ? null : COVERS[frequency];
}
