import type { RepairStatus } from '@prisma/client';
import { dueSoonAt } from '../vrms/due-dates';
import { isFinished } from '../vrms/ticket-statuses';

// Spec 0041, the due result rule (from spec 0030): the one place that turns a ticket's dates
// into a due state (open tickets) or a due result (closed ones). Pure; ticket lists, reports and
// emails read it.

export type DueResult =
  'NO_DUE_DATE' | 'OVERDUE' | 'DUE_SOON' | 'ON_TRACK' | 'ON_TIME' | 'LATE';

export const DUE_LABELS: Record<DueResult, string> = {
  NO_DUE_DATE: 'No due date',
  OVERDUE: 'Overdue',
  DUE_SOON: 'Due soon',
  ON_TRACK: 'On track',
  ON_TIME: 'On time',
  LATE: 'Late',
};

export type DueInput = {
  repairStatus: RepairStatus;
  createdAt: Date;
  dueAt: Date | null;
  closedAt: Date | null;
  /** Spec 0049, AC-14: the open hold, read while On hold. */
  holds?: readonly { expectedAt: Date }[];
};

/** Null for a CANCELLED ticket: blank in a report and never counted in on time %. */
export function dueResult(
  ticket: DueInput,
  now: Date,
  dueSoonHours: number,
): DueResult | null {
  if (ticket.repairStatus === 'CANCELLED') return null;
  // Spec 0049, AC-14: On hold is Overdue only past its hold's expected date, never Due soon
  const held = ticket.repairStatus === 'ON_HOLD';
  if (held && (ticket.holds ?? []).some((h) => h.expectedAt < now)) {
    return 'OVERDUE';
  }
  if (!ticket.dueAt) return 'NO_DUE_DATE';
  if (isFinished(ticket.repairStatus)) {
    // A reclosed ticket carries its latest closedAt, so it is judged on that one
    if (!ticket.closedAt) return null;
    return ticket.closedAt.getTime() <= ticket.dueAt.getTime()
      ? 'ON_TIME'
      : 'LATE';
  }
  if (held) return 'ON_TRACK';
  if (ticket.dueAt.getTime() < now.getTime()) return 'OVERDUE';
  const soon = dueSoonAt(ticket, dueSoonHours);
  if (soon && now.getTime() >= soon.getTime()) return 'DUE_SOON';
  return 'ON_TRACK';
}

/** On time % = On time / (On time + Late), null when the divisor is 0. */
export function onTimePercent(onTime: number, late: number): number | null {
  const total = onTime + late;
  if (total === 0) return null;
  return Math.round((onTime / total) * 1000) / 10;
}

/** The counts behind a percent tile; none when there is no percent to explain. */
export function tileRatio(
  tile: { ratio?: { count: string; of: string } },
  summary: Record<string, number | string | null>,
): { count: number; of: number } | null {
  if (!tile.ratio) return null;
  const num = (v: number | string | null | undefined) =>
    typeof v === 'number' ? v : 0;
  const of = num(summary[tile.ratio.of]);
  return of > 0 ? { count: num(summary[tile.ratio.count]), of } : null;
}

/** The same counts after a written value, so files and messages match the caption. */
export function withRatio(
  value: string,
  ratio: { count: number; of: number } | null,
): string {
  if (!ratio) return value;
  const n = (x: number) => x.toLocaleString('en-US');
  return `${value} (${n(ratio.count)} of ${n(ratio.of)})`;
}
