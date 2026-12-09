import { Prisma, PrismaClient, RepairStatus } from '@prisma/client';
import {
  auditData,
  SYSTEM_ACTOR,
  timeAutoStoppedEvent,
  timeEvent,
} from '../../src/modules/vrms/audit-events';
import { quarterHours } from '../../src/modules/vrms/time-log/split-hours';
import {
  capAt,
  manilaDayStart,
  progressPeriods,
} from '../../src/modules/vrms/time-log/time-rules';
import { between, chance, DAY, HOUR, uuid } from './random';
import { chiefOf, seedActor, seedPersonByEmail } from './shared-ids';
import { DEMO_MECHANICS } from './showcase';

// Spec 0039, AC-33: a year of logged time behind the repair story. Each worked ticket gets entries
// inside its In progress spans, mostly in shop hours, adding up to about what was typed at send,
// so most issues are backed and a few are flagged. Runs after every other draw.

const MINUTE = 60_000;
const CAP_RULES = { shiftEndMinutes: 17 * 60, overtimeHours: 3 };
/** Morning and afternoon, in hours after Manila midnight. */
const SHIFT = [
  [8, 12],
  [13, 17],
] as const;
const WORKED: RepairStatus[] = [
  'IN_PROGRESS',
  'ON_HOLD',
  'FOR_VERIFICATION',
  'CLOSED',
];

export type StoryTicket = {
  id: string;
  repairStatus: RepairStatus;
  workStartedAt: Date | null;
  closedAt: Date | null;
  statusChangedAt: Date;
  sentBackAt: Date | null;
  assignments: {
    mechanicId: string;
    assignedAt: Date;
    mechanic: { name: string; authUserId: string };
  }[];
  issues: { id: string; hoursSpent: unknown }[];
  auditLogs: { changes: unknown; createdAt: Date }[];
  /** Spec 0046: the ticket's garage, whose chief fixes its time (vrms.chief when absent) */
  garage?: { name: string };
};

/** Spec 0046: the chief who fixes a ticket's time is its own garage's. */
const timeChief = (ticket: Pick<StoryTicket, 'garage'> | undefined) =>
  seedPersonByEmail(chiefOf(ticket?.garage?.name ?? ''));

type Span = [number, number];
export type PlannedEntry = Prisma.TimeEntryCreateManyInput & {
  startedAt: Date;
  endedAt: Date | null;
  capAt: Date;
};

/** The parts of `window` the person is not already clocked in. */
function free(window: Span, busy: Span[]): Span[] {
  let parts: Span[] = [window];
  for (const [a, b] of busy) {
    parts = parts.flatMap(([from, to]): Span[] => {
      if (b <= from || a >= to) return [[from, to]];
      const left: Span[] = a > from ? [[from, a]] : [];
      return b < to ? [...left, [b, to]] : left;
    });
  }
  return parts;
}

/** Shop hours inside [from, to), Monday to Saturday. */
function shopWindows(from: number, to: number): Span[] {
  const windows: Span[] = [];
  for (let day = +manilaDayStart(new Date(from)); day < to; day += DAY) {
    if (new Date(day + 8 * HOUR).getUTCDay() === 0) continue;
    for (const [open, close] of SHIFT) {
      const a = Math.max(from, day + open * HOUR);
      const b = Math.min(to, day + close * HOUR);
      if (b > a) windows.push([a, b]);
    }
  }
  return windows;
}

const isShiftEnd = (t: number) =>
  t === +manilaDayStart(new Date(t)) + 17 * HOUR;

export function planTimeLog(
  tickets: StoryTicket[],
  time: { now: number; clock: number; demoUserIds: Set<string> },
) {
  const entries: PlannedEntry[] = [];
  const logged = new Map<string, number>();
  const autoStopped: { ticketId: string; name: string; at: Date }[] = [];
  const busy = new Map<string, Span[]>();
  const busyOf = (id: string) => {
    let list = busy.get(id);
    if (!list) busy.set(id, (list = []));
    return list;
  };

  // The clocks running right now come first: everything else fits before them
  const running = new Set<string>();
  const open = tickets.filter((t) => t.repairStatus === 'IN_PROGRESS');
  for (const demoFirst of [true, false]) {
    for (const ticket of open) {
      for (const a of ticket.assignments) {
        const demo = time.demoUserIds.has(a.mechanic.authUserId);
        if (demo !== demoFirst || running.has(a.mechanicId)) continue;
        if (!demo && !chance(0.4)) continue;
        const start = Math.max(
          time.clock - Math.round(between(10, 90)) * MINUTE,
          +a.assignedAt,
          +ticket.statusChangedAt,
        );
        if (start > time.clock - MINUTE) continue;
        running.add(a.mechanicId);
        busyOf(a.mechanicId).push([start, Number.MAX_SAFE_INTEGER]);
        entries.push({
          id: uuid(),
          repairTicketId: ticket.id,
          mechanicId: a.mechanicId,
          startedAt: new Date(start),
          endedAt: null,
          capAt: capAt(new Date(start), CAP_RULES),
          startSource: 'PHONE',
        });
      }
    }
  }

  const worked = tickets
    .filter(
      (t) =>
        t.workStartedAt &&
        WORKED.includes(t.repairStatus) &&
        time.now - +t.workStartedAt < 366 * DAY &&
        t.assignments.length > 0,
    )
    .sort((a, b) => +a.workStartedAt! - +b.workStartedAt!);

  for (const ticket of worked) {
    const typed = ticket.issues.reduce(
      (sum, i) => sum + Number(i.hoursSpent ?? 0),
      0,
    );
    const sent =
      ticket.repairStatus === 'FOR_VERIFICATION' ||
      ticket.repairStatus === 'CLOSED' ||
      ticket.sentBackAt !== null;
    // A few jobs were typed well above what the clock saw
    const gap = typed > 0 && chance(0.07);
    const target =
      typed > 0 && sent
        ? typed * (gap ? between(0.5, 0.65) : between(0.93, 1.07))
        : between(0.5, 4);
    const periods = progressPeriods(ticket.auditLogs, ticket).map((p): Span => [
      +p.from,
      p.to ? +p.to : time.clock - 2 * HOUR,
    ]);

    let total = 0;
    for (const a of ticket.assignments) {
      let need = Math.round((target / ticket.assignments.length) * 60) * MINUTE;
      const mine = busyOf(a.mechanicId);
      const spans = periods
        .map(([from, to]): Span => [Math.max(from, +a.assignedAt), to])
        .filter(([from, to]) => to > from);
      // Shop hours first, then any time the ticket was In progress
      const windows = [
        ...spans.flatMap(([from, to]) => shopWindows(from, to)),
        ...spans,
      ];
      for (const window of windows) {
        if (need < 5 * MINUTE) break;
        for (const [from, to] of free(window, mine)) {
          if (need < 5 * MINUTE) break;
          const cap = capAt(new Date(from), CAP_RULES);
          const end = Math.min(to, from + need, +cap);
          if (end - from < 5 * MINUTE) continue;
          need -= end - from;
          total += end - from;
          mine.push([from, end]);
          const entry: PlannedEntry = {
            id: uuid(),
            repairTicketId: ticket.id,
            mechanicId: a.mechanicId,
            startedAt: new Date(from),
            endedAt: new Date(end),
            capAt: cap,
            startSource: 'PHONE',
            endSource: 'PHONE',
            endReason: periods.some(([, p]) => p === end) ? 'STATUS' : 'PAUSE',
          };
          if (entry.endReason === 'STATUS') entry.endSource = 'SYSTEM';
          if (chance(0.14)) {
            entry.startSource = 'WEB';
            if (entry.endReason === 'PAUSE') entry.endSource = 'WEB';
          } else if (chance(0.06)) {
            entry.offline = true;
          } else if (chance(0.03)) {
            entry.backdated = true;
          } else if (chance(0.02)) {
            entry.adjusted = true;
          }
          if (isShiftEnd(end) && chance(0.12)) {
            entry.endReason = 'SHIFT_END';
            entry.endSource = 'SYSTEM';
            autoStopped.push({
              ticketId: ticket.id,
              name: a.mechanic.name,
              at: new Date(end),
            });
          } else if (entry.endReason === 'PAUSE' && chance(0.02)) {
            entry.endReason = 'CORRECTED';
            entry.endSource = 'CHIEF';
            entry.correctedAt = new Date(
              Math.min(end + between(1, 20) * HOUR, time.clock - MINUTE),
            );
            entry.correctedByUserId = timeChief(ticket).id;
            entry.correctedByName = timeChief(ticket).name;
          }
          entries.push(entry);
        }
      }
    }

    // Shares as typed; a ticket with too little room keeps none, like work from before the log
    if (!sent || total < target * HOUR * 0.8) continue;
    for (const issue of ticket.issues) {
      const share =
        typed > 0
          ? Number(issue.hoursSpent ?? 0) / typed
          : 1 / ticket.issues.length;
      logged.set(issue.id, quarterHours((total / 1000) * share));
    }
  }

  // One removed entry: the same stretch clocked twice
  const twin = [...entries].reverse().find((e) => e.endedAt && !e.correctedAt);
  if (twin?.endedAt) {
    entries.push({
      ...twin,
      id: uuid(),
      removedAt: new Date(
        Math.min(+twin.endedAt + 2 * HOUR, time.clock - MINUTE),
      ),
      removedByUserId: timeChief(
        tickets.find((t) => t.id === twin.repairTicketId),
      ).id,
      removedByName: timeChief(
        tickets.find((t) => t.id === twin.repairTicketId),
      ).name,
      removeReason: 'Clocked twice by mistake.',
    });
  }
  return { entries, logged, autoStopped };
}

export async function seedTimeLog(
  prisma: PrismaClient,
  now: number,
  clock: number,
) {
  const tickets = await prisma.repairTicket.findMany({
    where: {
      workStartedAt: { not: null },
      // A shop did the work on an outsourced job
      outsourcedJobs: { none: { state: 'CLOSED' } },
    },
    select: {
      id: true,
      // Spec 0046: time fixes are made by the ticket's garage chief
      garage: { select: { name: true } },
      repairStatus: true,
      workStartedAt: true,
      closedAt: true,
      statusChangedAt: true,
      sentBackAt: true,
      assignments: {
        select: {
          mechanicId: true,
          assignedAt: true,
          mechanic: { select: { name: true, authUserId: true } },
        },
        orderBy: { mechanicId: 'asc' },
      },
      issues: {
        select: { id: true, hoursSpent: true },
        orderBy: { id: 'asc' },
      },
      auditLogs: { select: { changes: true, createdAt: true } },
    },
    orderBy: [{ createdAt: 'asc' }, { repairNumber: 'asc' }],
  });
  const demo = await prisma.mechanic.findMany({
    where: { email: { in: DEMO_MECHANICS } },
    select: { authUserId: true },
  });
  const plan = planTimeLog(tickets, {
    now,
    clock,
    demoUserIds: new Set(demo.map((m) => m.authUserId)),
  });

  for (let i = 0; i < plan.entries.length; i += 1000) {
    await prisma.timeEntry.createMany({
      data: plan.entries.slice(i, i + 1000),
    });
  }
  // One write per distinct value, quarter hours repeat a lot
  const byHours = new Map<number, string[]>();
  for (const [id, hours] of plan.logged) {
    byHours.set(hours, [...(byHours.get(hours) ?? []), id]);
  }
  for (const [loggedHours, ids] of byHours) {
    await prisma.repairIssue.updateMany({
      where: { id: { in: ids } },
      data: { loggedHours },
    });
  }
  await prisma.auditLog.createMany({
    data: plan.autoStopped.map((s) => ({
      repairTicketId: s.ticketId,
      ...auditData(SYSTEM_ACTOR, timeAutoStoppedEvent(s.name, s.at), s.at),
    })),
  });
  // The chief's trail behind every corrected and removed entry
  const names = new Map(
    tickets.flatMap((t) =>
      t.assignments.map((a) => [a.mechanicId, a.mechanic.name] as const),
    ),
  );
  const garageOf = new Map(tickets.map((t) => [t.id, t.garage.name]));
  const fixes = plan.entries.flatMap((e) => {
    const chief = seedActor(chiefOf(garageOf.get(e.repairTicketId) ?? ''));
    const at = (e.removedAt ?? e.correctedAt) as Date | null | undefined;
    if (!at) return [];
    const event = timeEvent(
      e.removedAt ? 'TIME_REMOVED' : 'TIME_CORRECTED',
      names.get(e.mechanicId) ?? 'Mechanic',
      { startedAt: e.startedAt, endedAt: e.endedAt },
      e.removedAt ? null : { startedAt: e.startedAt, endedAt: e.endedAt },
      e.removedAt
        ? 'Clocked twice by mistake.'
        : 'Forgot to pause for the break; set to when the work stopped.',
    );
    return [
      {
        repairTicketId: e.repairTicketId,
        ...chief,
        action: event.action,
        changes: event.changes,
        note: event.note,
        createdAt: at,
      },
    ];
  });
  await prisma.auditLog.createMany({ data: fixes });
  const touched = [
    ...fixes.map((f) => ({ ticketId: f.repairTicketId, at: f.createdAt })),
    ...plan.autoStopped,
  ];
  for (const s of touched) {
    await prisma.repairTicket.updateMany({
      where: { id: s.ticketId, lastActivityAt: { lt: s.at } },
      data: { lastActivityAt: s.at },
    });
  }
  console.log(
    `  Time log: ${plan.entries.length} entries (${plan.entries.filter((e) => !e.endedAt).length} running), ${plan.logged.size} issues with logged hours\n`,
  );
}
