import { BadRequestException } from '@nestjs/common';
import { resolvePeriod } from '../reports/period';

// Spec 0043, Dates and Chart steps: all calendar boundaries are Asia/Manila (UTC+8, no DST),
// `from` inclusive and `to` exclusive.

export const NUMBER_KEYS = [
  'closed',
  'days',
  'ontime',
  'spend',
  'repeat',
  'first',
  'replaced',
  'ai',
] as const;
export type NumberKey = (typeof NUMBER_KEYS)[number];

export const ANALYTICS_PERIODS = [
  'last_month',
  'last_3_months',
  'last_6_months',
  'last_12_months',
  'this_year',
  'custom',
] as const;
export type AnalyticsPeriod = (typeof ANALYTICS_PERIODS)[number];

export type AnalyticsBucket = 'day' | 'week' | 'month';

export interface AnalyticsPeriodRange {
  from: string;
  to: string;
  previousFrom: string;
  previousTo: string;
}

export type ResolvedAnalyticsPeriod = {
  from: Date;
  to: Date;
  previousFrom: Date;
  previousTo: Date;
  range: AnalyticsPeriodRange;
};

export type DateStep = { from: Date; to: Date };

const OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;

const MONTH_PRESET_COUNT: Record<
  'last_month' | 'last_3_months' | 'last_6_months' | 'last_12_months',
  number
> = {
  last_month: 1,
  last_3_months: 3,
  last_6_months: 6,
  last_12_months: 12,
};

const EARLY_MONTH_KEYS: ReadonlySet<NumberKey> = new Set([
  'ontime',
  'repeat',
  'first',
  'ai',
]);

function manilaParts(at: Date): { y: number; m: number; d: number } {
  const shifted = new Date(at.getTime() + OFFSET_MS);
  return {
    y: shifted.getUTCFullYear(),
    m: shifted.getUTCMonth(),
    d: shifted.getUTCDate(),
  };
}

function manilaMidnight(y: number, m: number, d: number): Date {
  return new Date(Date.UTC(y, m, d) - OFFSET_MS);
}

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
}

export function formatManilaDay(at: Date): string {
  return new Date(at.getTime() + OFFSET_MS).toISOString().slice(0, 10);
}

function badPeriod(message: string): never {
  throw new BadRequestException({ code: 'BAD_PERIOD', message });
}

export function resolveAnalyticsPeriod(
  rawPeriod: string | undefined,
  from: string | undefined,
  to: string | undefined,
  now: Date,
): ResolvedAnalyticsPeriod {
  const preset =
    rawPeriod && rawPeriod.length > 0
      ? rawPeriod
      : from || to
        ? 'custom'
        : 'last_6_months';
  if (!(ANALYTICS_PERIODS as readonly string[]).includes(preset)) {
    badPeriod('Unknown period.');
  }

  const today = manilaParts(now);
  const todayStart = manilaMidnight(today.y, today.m, today.d);
  const endOfToday = manilaMidnight(today.y, today.m, today.d + 1);

  let curFrom: Date;
  let curTo: Date;
  let prevFrom: Date;
  let prevTo: Date;

  const typed = preset as AnalyticsPeriod;
  if (typed === 'this_year') {
    curFrom = manilaMidnight(today.y, 0, 1);
    curTo = endOfToday;
    prevFrom = manilaMidnight(today.y - 1, 0, 1);
    const prevLastDay = Math.min(today.d, daysInMonth(today.y - 1, today.m));
    prevTo = manilaMidnight(today.y - 1, today.m, prevLastDay + 1);
  } else if (typed === 'custom') {
    const raw = resolvePeriod('custom', from, to, now);
    if (raw.from.getTime() > todayStart.getTime()) {
      badPeriod('The start cannot be after today.');
    }
    curFrom = raw.from;
    curTo = raw.to.getTime() > endOfToday.getTime() ? endOfToday : raw.to;
    const spanMs = curTo.getTime() - curFrom.getTime();
    prevTo = curFrom;
    prevFrom = new Date(curFrom.getTime() - spanMs);
  } else {
    const months = MONTH_PRESET_COUNT[typed];
    curFrom = manilaMidnight(today.y, today.m - months, 1);
    curTo = manilaMidnight(today.y, today.m, 1);
    prevFrom = manilaMidnight(today.y, today.m - months * 2, 1);
    prevTo = curFrom;
  }

  return {
    from: curFrom,
    to: curTo,
    previousFrom: prevFrom,
    previousTo: prevTo,
    range: {
      from: formatManilaDay(curFrom),
      to: formatManilaDay(curTo),
      previousFrom: formatManilaDay(prevFrom),
      previousTo: formatManilaDay(prevTo),
    },
  };
}

export function pickBucket(
  key: NumberKey,
  from: Date,
  to: Date,
): AnalyticsBucket {
  const days = Math.round((to.getTime() - from.getTime()) / DAY_MS);
  if (days <= 14) return 'day';
  const start = manilaParts(from);
  const last = manilaParts(new Date(to.getTime() - DAY_MS));
  const touchedMonths = (last.y - start.y) * 12 + (last.m - start.m) + 1;
  if (EARLY_MONTH_KEYS.has(key) && touchedMonths >= 3) return 'month';
  if (days <= 100) return 'week';
  return 'month';
}

export function buildSteps(
  from: Date,
  to: Date,
  bucket: AnalyticsBucket,
): DateStep[] {
  const days = Math.round((to.getTime() - from.getTime()) / DAY_MS);
  if (days <= 0) return [];

  if (bucket === 'day') {
    return Array.from({ length: days }, (_, i) => ({
      from: new Date(from.getTime() + i * DAY_MS),
      to: new Date(from.getTime() + (i + 1) * DAY_MS),
    }));
  }

  if (bucket === 'week') {
    const ends: number[] = [];
    for (let offset = 7; offset < days; offset += 7) ends.push(offset);
    ends.push(days);
    if (ends.length >= 2 && ends[ends.length - 1] - ends[ends.length - 2] < 4) {
      ends.splice(ends.length - 2, 1);
    }
    const points = [0, ...ends];
    return points.slice(0, -1).map((start, i) => ({
      from: new Date(from.getTime() + start * DAY_MS),
      to: new Date(from.getTime() + points[i + 1] * DAY_MS),
    }));
  }

  const steps: DateStep[] = [];
  let cursor = from;
  while (cursor.getTime() < to.getTime()) {
    const { y, m } = manilaParts(cursor);
    const nextMonth = manilaMidnight(y, m + 1, 1);
    const stepEnd = nextMonth.getTime() < to.getTime() ? nextMonth : to;
    steps.push({ from: cursor, to: stepEnd });
    cursor = stepEnd;
  }
  return steps;
}

/** Threshold array for PostgreSQL `width_bucket(ts, bounds)`: length `steps.length + 1`. */
export function stepBounds(steps: DateStep[]): Date[] {
  return steps.length === 0 ? [] : [steps[0].from, ...steps.map((s) => s.to)];
}
