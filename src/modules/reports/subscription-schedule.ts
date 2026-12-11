import type { Frequency } from './report-types';

// Spec 0041, AC-36: when a subscription sends and what it covers. Philippine time (UTC+8, no
// daylight saving). Pure, so the calendar rules are tested alone.

const OFFSET_MS = 8 * 3_600_000;

/** The Manila calendar day of an instant, as [year, month, day]. */
function manilaParts(at: Date): [number, number, number] {
  const wall = new Date(at.getTime() + OFFSET_MS);
  return [wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate()];
}

/** The instant of `minute` minutes after midnight in Manila on a calendar day (days and months may overflow). */
function at(y: number, m: number, d: number, minute = 0): Date {
  return new Date(Date.UTC(y, m, d, 0, minute) - OFFSET_MS);
}

/** The Manila midnight that starts the day holding `when`. */
function dayStart(when: Date): Date {
  const [y, m, d] = manilaParts(when);
  return at(y, m, d);
}

/** A day of the month for `MONTHLY`: 1 to 28, or the last day of whichever month it is. */
export const LAST_DAY_OF_MONTH = -1;

/**
 * A schedule's own choices (spec 0041 follow up, QA Dec 2026). Each one left out keeps the
 * cadence's default: every day; Mondays; the 1st; the `reports.subscription_hour` setting.
 */
export type ScheduleOptions = {
  /** Days of the week, 0 Sunday to 6 Saturday, for DAILY (weekdays only) and WEEKLY (one or more). */
  days?: readonly number[] | null;
  /** MONTHLY: 1 to 28, or LAST_DAY_OF_MONTH. */
  monthDay?: number | null;
  /** Minutes after midnight, Manila time. */
  minute?: number | null;
};

const lastDayOf = (y: number, m: number) =>
  new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
const weekdayOf = (y: number, m: number, d: number) =>
  new Date(Date.UTC(y, m, d)).getUTCDay();

/** Every send of the schedule in a window around `now`, oldest first. */
function slotsAround(
  frequency: Frequency,
  hour: number,
  now: Date,
  options: ScheduleOptions = {},
): Date[] {
  const minute = options.minute ?? hour * 60;
  const [y, m, d] = manilaParts(now);
  const slots: Date[] = [];
  switch (frequency) {
    case 'DAILY':
    case 'WEEKLY': {
      const fallback = frequency === 'WEEKLY' ? [1] : [0, 1, 2, 3, 4, 5, 6];
      const days = options.days?.length ? options.days : fallback;
      // Two sends back and one ahead, with at most a week between sends
      for (let k = -15; k <= 8; k++) {
        if (days.includes(weekdayOf(y, m, d + k)))
          slots.push(at(y, m, d + k, minute));
      }
      break;
    }
    case 'MONTHLY':
      for (let k = -3; k <= 2; k++) {
        const wanted = options.monthDay ?? 1;
        const day = wanted === LAST_DAY_OF_MONTH ? lastDayOf(y, m + k) : wanted;
        slots.push(at(y, m + k, day, minute));
      }
      break;
    case 'YEARLY':
      for (let k = -2; k <= 1; k++) slots.push(at(y + k, 0, 1, minute));
      break;
  }
  return slots;
}

/** The first send strictly after `now`. */
export function nextSlot(
  frequency: Frequency,
  hour: number,
  now: Date,
  options?: ScheduleOptions,
): Date {
  const slots = slotsAround(frequency, hour, now, options);
  return slots.find((slot) => slot > now) as Date;
}

/**
 * What a send at `now` covers: from the send before the latest one that has passed to that
 * latest one, as whole Manila days, so after downtime only the latest missed period is sent.
 * With the defaults that is the previous week (Monday to Monday), month or year. Daily reports
 * are snapshots; their period is the slot's own day, which only serves the once per period guard.
 */
export function coveredPeriod(
  frequency: Frequency,
  hour: number,
  now: Date,
  options?: ScheduleOptions,
): { from: Date; to: Date } {
  const past = slotsAround(frequency, hour, now, options).filter(
    (slot) => slot <= now,
  );
  const latest = past[past.length - 1];
  if (frequency === 'DAILY') {
    const [y, m, d] = manilaParts(latest);
    return { from: at(y, m, d), to: at(y, m, d + 1) };
  }
  return { from: dayStart(past[past.length - 2]), to: dayStart(latest) };
}

/** True when a schedule differs from its cadence's default days (not the time). */
export function hasCustomDays(
  frequency: Frequency,
  options: ScheduleOptions = {},
): boolean {
  if (frequency === 'WEEKLY')
    return (
      !!options.days?.length &&
      !(options.days.length === 1 && options.days[0] === 1)
    );
  if (frequency === 'MONTHLY')
    return options.monthDay != null && options.monthDay !== 1;
  return false;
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
  options?: ScheduleOptions,
): string | null {
  if (dateBasis === 'none') return null;
  // Mon and Thu, or the 15th: each send covers the days since the one before
  return hasCustomDays(frequency, options)
    ? 'Covers the days since the previous send'
    : COVERS[frequency];
}

/** A stored subscription's choices as the schedule takes them. */
export function optionsOf(row: {
  daysOfWeek: number[];
  dayOfMonth: number | null;
  sendMinute: number | null;
}): ScheduleOptions {
  return {
    days: row.daysOfWeek.length ? row.daysOfWeek : null,
    monthDay: row.dayOfMonth,
    minute: row.sendMinute,
  };
}

/** "07:00" for minutes after midnight. */
export function clockText(minute: number): string {
  const hh = String(Math.floor(minute / 60)).padStart(2, '0');
  const mm = String(minute % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}
