import { BadRequestException } from '@nestjs/common';

// Spec 0041, AC-14: every period boundary is Philippine time (Asia/Manila, UTC+8, no daylight
// saving), `from` inclusive and `to` exclusive. The web's lib/period.ts follows the same rule.

export const PERIOD_PRESETS = [
  'today',
  'yesterday',
  'this_week',
  'last_week',
  'this_month',
  'last_month',
  'this_year',
  'last_year',
  'custom',
] as const;
export type PeriodPreset = (typeof PERIOD_PRESETS)[number];

export type Period = { from: Date; to: Date };

const OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;
const MAX_RANGE_YEARS = 5;

/** The Manila calendar day of an instant, as a UTC midnight stand-in for arithmetic. */
function manilaDay(at: Date): Date {
  const shifted = new Date(at.getTime() + OFFSET_MS);
  return new Date(
    Date.UTC(
      shifted.getUTCFullYear(),
      shifted.getUTCMonth(),
      shifted.getUTCDate(),
    ),
  );
}

/** A stand-in Manila-midnight date back to the real instant. */
function toInstant(stand: Date): Date {
  return new Date(stand.getTime() - OFFSET_MS);
}

function bad(message: string): never {
  throw new BadRequestException({ code: 'BAD_PERIOD', message });
}

/** "2026-12-05" as Manila midnight. */
function parseDay(value: string | undefined): Date | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [y, m, d] = value.split('-').map(Number);
  const stand = new Date(Date.UTC(y, m - 1, d));
  if (
    stand.getUTCFullYear() !== y ||
    stand.getUTCMonth() !== m - 1 ||
    stand.getUTCDate() !== d
  ) {
    return null;
  }
  return toInstant(stand);
}

export function resolvePeriod(
  preset: PeriodPreset,
  from: string | undefined,
  to: string | undefined,
  now: Date,
): Period {
  const today = manilaDay(now);
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  const utc = (yy: number, mm: number, dd: number) =>
    toInstant(new Date(Date.UTC(yy, mm, dd)));
  // Monday based weeks
  const weekday = (today.getUTCDay() + 6) % 7;

  switch (preset) {
    case 'today':
      return { from: toInstant(today), to: utc(y, m, today.getUTCDate() + 1) };
    case 'yesterday':
      return {
        from: utc(y, m, today.getUTCDate() - 1),
        to: toInstant(today),
      };
    case 'this_week':
      return {
        from: utc(y, m, today.getUTCDate() - weekday),
        to: utc(y, m, today.getUTCDate() - weekday + 7),
      };
    case 'last_week':
      return {
        from: utc(y, m, today.getUTCDate() - weekday - 7),
        to: utc(y, m, today.getUTCDate() - weekday),
      };
    case 'this_month':
      return { from: utc(y, m, 1), to: utc(y, m + 1, 1) };
    case 'last_month':
      return { from: utc(y, m - 1, 1), to: utc(y, m, 1) };
    case 'this_year':
      return { from: utc(y, 0, 1), to: utc(y + 1, 0, 1) };
    case 'last_year':
      return { from: utc(y - 1, 0, 1), to: utc(y, 0, 1) };
    case 'custom': {
      const f = parseDay(from);
      const t = parseDay(to);
      if (!f || !t) bad('A custom period needs both dates as YYYY-MM-DD.');
      if (f.getTime() >= t.getTime()) bad('The start must be before the end.');
      if ((t.getTime() - f.getTime()) / DAY_MS > MAX_RANGE_YEARS * 366) {
        bad(`A period holds at most ${MAX_RANGE_YEARS} years.`);
      }
      return { from: f, to: t };
    }
  }
}
