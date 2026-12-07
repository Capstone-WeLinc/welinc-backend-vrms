import {
  DueAtSource,
  PrismaClient,
  RepairStatus,
} from '@prisma/client';
import { dueDateEvent } from '../../src/modules/vrms/audit-events';
import { DAY, HOUR, manilaDateKey, manilaMonth } from './random';
import { seedActor, VRMS_ADMIN } from './shared-ids';

// Spec 0032: due results that look like a working garage. About 4 of 5 closed repairs met their
// date, a little differently each month, and only the jobs with a known hold up are overdue now:
// the showcase's late ones (waiting for parts) and the overhaul running late at an outside shop.
// No random draws. Moving a date the history already shows adds its own line to that history.

/** Share closed on time, by Manila month (January first). */
const ON_TIME = [
  0.8, 0.77, 0.84, 0.81, 0.76, 0.85, 0.79, 0.83, 0.78, 0.86, 0.82, 0.8,
];

const MOVED_REASON =
  'Moved to match the part’s delivery; the truck was not booked.';

export type DueTicket = {
  id: string;
  repairStatus: RepairStatus;
  createdAt: Date;
  closedAt: Date | null;
  dueAt: Date | null;
  dueAtSource: DueAtSource | null;
  /** The history already shows a due date change. */
  dueMoved: boolean;
};

/** Whole days after the ticket was logged: the first such date after `t`. */
const dayAfter = (createdAt: Date, t: number) =>
  new Date(+createdAt + (Math.floor((t - +createdAt) / DAY) + 1) * DAY);

export function planDueDates(
  tickets: DueTicket[],
  time: { now: number; lateIds: Set<string> },
) {
  const moves = new Map<string, Date>();
  /** The moves that need a history line, with when it was written. */
  const trail = new Map<string, Date>();
  const movable = (t: DueTicket) =>
    !t.dueMoved && t.dueAtSource !== 'OUTSOURCE';
  const overrun = (t: DueTicket) => +t.closedAt! - +t.dueAt!;

  const months = new Map<string, DueTicket[]>();
  for (const t of tickets) {
    if (t.repairStatus !== 'CLOSED' || !t.closedAt || !t.dueAt) continue;
    const month = manilaDateKey(+t.closedAt).slice(0, 6);
    months.set(month, [...(months.get(month) ?? []), t]);
  }
  for (const list of months.values()) {
    const share = ON_TIME[manilaMonth(+list[0].closedAt!)];
    const late = Math.round(list.length * (1 - share));
    // More late dates with a history than the month allows: the Admin moved some again
    const fixed = list.filter((t) => !movable(t) && overrun(t) > 0);
    for (const t of fixed
      .filter((t) => t.dueAtSource !== 'OUTSOURCE')
      .slice(0, Math.max(0, fixed.length - late))) {
      moves.set(t.id, dayAfter(t.createdAt, +t.closedAt!));
      trail.set(t.id, new Date(+t.closedAt! - HOUR));
    }
    const fixedLate = fixed.filter((t) => !moves.has(t.id)).length;
    // The jobs that overran most stay late (long holds and send backs)
    const ranked = list
      .filter(movable)
      .sort((a, b) => overrun(b) - overrun(a) || a.id.localeCompare(b.id));
    ranked.forEach((t, i) => {
      if (i < late - fixedLate) {
        const due = +t.closedAt! - 3 * HOUR;
        if (overrun(t) <= 0 && due > +t.createdAt + HOUR) {
          moves.set(t.id, new Date(due));
        }
      } else if (overrun(t) > 0) {
        moves.set(t.id, dayAfter(t.createdAt, +t.closedAt!));
      }
    });
  }

  let spread = 0;
  for (const t of tickets) {
    const open = t.repairStatus !== 'CLOSED' && t.repairStatus !== 'CANCELLED';
    if (!open || !t.dueAt || +t.dueAt >= time.now) continue;
    // A shop's own promised date that has passed is a real delay
    if (time.lateIds.has(t.id) || t.dueAtSource === 'OUTSOURCE') continue;
    // One to four days ahead, so the next days don't turn them all red
    moves.set(t.id, dayAfter(t.createdAt, time.now + (spread++ % 4) * DAY));
  }
  return { moves, trail };
}

export async function seedDueResults(
  prisma: PrismaClient,
  now: number,
  lateIds: Set<string>,
) {
  const rows = await prisma.repairTicket.findMany({
    select: {
      id: true,
      repairStatus: true,
      createdAt: true,
      closedAt: true,
      dueAt: true,
      dueAtSource: true,
      updatedAt: true,
      lastActivityAt: true,
      auditLogs: { select: { changes: true } },
    },
    orderBy: [{ createdAt: 'asc' }, { repairNumber: 'asc' }],
  });
  const tickets = rows.map((t) => ({ ...t, dueMoved: hasDueChange(t) }));
  const { moves, trail } = planDueDates(tickets, { now, lateIds });
  const byId = new Map(rows.map((t) => [t.id, t]));
  const admin = seedActor(VRMS_ADMIN.email);
  for (const [id, dueAt] of moves) {
    const ticket = byId.get(id)!;
    const at = trail.get(id);
    if (at) {
      const event = dueDateEvent(ticket.dueAt, dueAt, MOVED_REASON);
      await prisma.auditLog.create({
        data: {
          repairTicketId: id,
          ...admin,
          action: event.action,
          changes: event.changes,
          note: event.note,
          createdAt: at,
        },
      });
    }
    await prisma.repairTicket.update({
      where: { id },
      data: {
        dueAt,
        updatedAt: ticket.updatedAt,
        ...(at && {
          dueAtSource: 'MANUAL',
          lastActivityAt: at > ticket.lastActivityAt ? at : undefined,
        }),
      },
    });
  }
  console.log(`  Due dates: ${moves.size} settled\n`);
}

export function hasDueChange(ticket: { auditLogs: { changes: unknown }[] }) {
  return ticket.auditLogs.some((a) =>
    (a.changes as { field: string }[]).some((c) => c.field === 'dueAt'),
  );
}
