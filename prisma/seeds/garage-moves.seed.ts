import { createHash } from 'node:crypto';
import {
  Prisma,
  PrismaClient,
  RepairPriority,
  RepairStatus,
} from '@prisma/client';
import {
  createdEvent,
  garageEvent,
  mechanicsChangedEvent,
  statusEvent,
  type AuditEventData,
} from '../../src/modules/vrms/audit-events';
import {
  computeDueAt,
  decimalHours,
  type DueSettings,
} from '../../src/modules/vrms/due-dates';
import { issueDescription } from '../../src/modules/vrms/ticket-inputs';
import { OPEN_STATUSES } from '../../src/modules/vrms/ticket-statuses';
import { SETTINGS_CATALOG } from '../../src/settings/catalog';
import { addWorkHours, HOUR, manilaDateKey, subtractWorkHours } from './random';
import {
  CHIEF_AT,
  chiefOf,
  NAMED_MECHANICS,
  seedActor,
  VRMS_ADMIN,
} from './shared-ids';
import { DEMO_MECHANICS } from './showcase';

// Spec 0046, AC-28: people working in garages they were lent to, and tickets passed to another
// garage. It runs after the repairs, once every garage has its crew, and draws nothing random, so
// the stories under it never move. It creates its own tickets on free linked trucks and crews only
// non-demo mechanics, so the showcase stays as built. Each Chief only ever moves a ticket out of
// their own garage, and nothing here is signed off, so the sign off lock (nobody verifies in
// another garage) still holds.

export const GARAGES = ['Sta. Rosa', 'Marikina', 'Pulilan'] as const;
type GarageName = (typeof GARAGES)[number];
const MIN = 60_000;

export type IssueSpec = {
  category: string;
  priority: RepairPriority;
  rootCause: string;
  report: string;
};

export type LendingStory = {
  garage: GarageName;
  lender: GarageName;
};

export type MoveStory = {
  from: GarageName;
  to: GarageName;
  status: RepairStatus;
  keep: boolean;
  reason: string;
  issue: IssueSpec;
  holdNote?: string;
};

/**
 * One extra hand on the garage's Assigned showcase ticket (its late job), from the next garage
 * round. No ticket of its own: the demo keeps about a third of the fleet in the shop.
 */
export const LENDINGS: LendingStory[] = [
  { garage: 'Sta. Rosa', lender: 'Marikina' },
  { garage: 'Marikina', lender: 'Pulilan' },
  { garage: 'Pulilan', lender: 'Sta. Rosa' },
];

/** The one move kept as an open ticket: a held job passed to the garage that stocks the part (AC-17). */
export const MOVES: MoveStory[] = [
  {
    // waiting on a part the other garage has; the mechanic goes along (borrowed there)
    from: 'Marikina',
    to: 'Pulilan',
    status: RepairStatus.ON_HOLD,
    keep: true,
    reason:
      'The truck was towed to Pulilan, which stocks the part we are waiting on.',
    issue: {
      category: 'Engine',
      priority: RepairPriority.MEDIUM,
      rootCause: 'Fuel feed pump leaking diesel',
      report:
        'Hard morning starts and diesel dripping along the pump housing after the Antipolo delivery run.',
    },
    holdNote:
      'Waiting for replacement fuel feed pump seal kit; Marikina parts room is out of stock.',
  },
];

function settingDefault(key: string): number {
  const entry = SETTINGS_CATALOG.find((e) => e.key === key);
  if (!entry || typeof entry.default !== 'number') {
    throw new Error(`No int setting ${key}`);
  }
  return entry.default;
}

const DUE_SETTINGS: DueSettings = {
  priorityHours: {
    CRITICAL: settingDefault('tickets.due_hours_critical'),
    HIGH: settingDefault('tickets.due_hours_high'),
    MEDIUM: settingDefault('tickets.due_hours_medium'),
    LOW: settingDefault('tickets.due_hours_low'),
  },
  knowledgeOn: true,
};

const fixedId = (kind: number, n: number) =>
  `5eed0046-000${kind}-4000-8000-${String(n).padStart(12, '0')}`;

function nextRepairNumber(
  createdAt: number,
  seedKey: string,
  taken: Set<string>,
): string {
  const date = manilaDateKey(createdAt);
  for (let attempt = 0; ; attempt++) {
    const hash = createHash('sha256')
      .update(`garage-move:${seedKey}:${attempt}`)
      .digest()
      .readUInt32BE(0);
    const suffix = (hash % 36 ** 4).toString(36).toUpperCase().padStart(4, '0');
    const candidate = `REP-${date}-${suffix}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
}

type VehicleRow = Prisma.VehicleGetPayload<{
  include: {
    garage: true;
    repairTickets: {
      select: {
        odometer: true;
        closingOdometer: true;
        closedAt: true;
        createdAt: true;
        driverId: true;
        repairStatus: true;
      };
    };
    retirementRequests: {
      select: { status: true };
    };
  };
}>;

type MechanicRow = Prisma.MechanicGetPayload<Record<string, never>>;

type ActorCols = {
  actorUserId: string | null;
  actorName: string;
  actorEmail: string | null;
  actorRole: string | null;
};

function mechanicActor(m: MechanicRow): ActorCols {
  if (m.email) {
    const manifest = seedActor(m.email);
    if (manifest.actorUserId) return manifest;
  }
  return {
    actorUserId: m.authUserId,
    actorName: m.name,
    actorEmail: m.email,
    actorRole: m.role ?? 'MECHANIC',
  };
}

function vehicleOdometer(v: VehicleRow): number {
  const ticketMax = (v.repairTickets ?? []).reduce((top, t) => {
    if (t.repairStatus === RepairStatus.CANCELLED) return top;
    return Math.max(top, t.odometer, t.closingOdometer ?? 0);
  }, 0);
  return Math.max(v.odometer, ticketMax);
}

function lastTicketEnd(v: VehicleRow): number {
  let latest = -Infinity;
  for (const t of v.repairTickets ?? []) {
    const at = (t.closedAt ?? t.createdAt).getTime();
    if (at > latest) latest = at;
  }
  return latest;
}

function openTimeline(now: number, after: number) {
  const floor = Number.isFinite(after) ? after + 10 * MIN : -Infinity;
  const createdAt = Math.max(subtractWorkHours(now, 2.5), floor);
  const moveAt = Math.min(addWorkHours(createdAt, 0.75), now - 15 * MIN);
  if (createdAt < moveAt && moveAt < now) return { createdAt, moveAt };
  const start = Math.max(floor, now - 30 * MIN);
  if (start >= now - 10) return null;
  return { createdAt: start, moveAt: Math.floor((start + now) / 2) };
}

function onHoldTimeline(now: number, after: number, index: number) {
  const floor = Number.isFinite(after) ? after + 10 * MIN : -Infinity;
  const createdAt = Math.max(subtractWorkHours(now, 7 + index * 1.5), floor);
  const assignAt = addWorkHours(createdAt, 0.5);
  const startAt = addWorkHours(assignAt, 0.5);
  const holdAt = addWorkHours(startAt, 2.5);
  const moveAt = Math.min(addWorkHours(holdAt, 1), now - 10 * MIN);
  if (
    createdAt < assignAt &&
    assignAt < startAt &&
    startAt < holdAt &&
    holdAt < moveAt &&
    moveAt + 1 < now
  ) {
    return { createdAt, assignAt, startAt, holdAt, moveAt };
  }
  const start = Math.max(floor, now - 4 * HOUR);
  const end = now - 1000;
  if (end - start < 10) return null;
  const step = Math.floor((end - start) / 5);
  return {
    createdAt: start,
    assignAt: start + step,
    startAt: start + step * 2,
    holdAt: start + step * 3,
    moveAt: start + step * 4,
  };
}

export async function seedGarageMoves(prisma: PrismaClient, now: number) {
  console.log('Lending mechanics and moving tickets between garages...');
  const demoIds = new Set(NAMED_MECHANICS.map((m) => m.id));
  const demoEmails = new Set(DEMO_MECHANICS.map((e) => e.toLowerCase()));
  const isDemo = (m: Pick<MechanicRow, 'authUserId' | 'email'>) =>
    demoIds.has(m.authUserId) ||
    (m.email != null && demoEmails.has(m.email.toLowerCase()));

  const [garages, mechanics, vehicles, drivers, categories, existingTickets] =
    await Promise.all([
      prisma.garage.findMany({ where: { isActive: true, deletedAt: null } }),
      prisma.mechanic.findMany({
        where: { isActive: true, assignable: true, role: 'MECHANIC' },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      }),
      prisma.vehicle.findMany({
        where: {
          isActive: true,
          deletedAt: null,
          vmmsVehicleId: { not: null },
          garageId: { not: null },
          repairTickets: { none: { repairStatus: { in: OPEN_STATUSES } } },
          retirementRequests: { none: { status: 'WAITING' } },
        },
        include: {
          garage: true,
          repairTickets: {
            select: {
              odometer: true,
              closingOdometer: true,
              closedAt: true,
              createdAt: true,
              driverId: true,
              repairStatus: true,
            },
            orderBy: { createdAt: 'desc' },
          },
          retirementRequests: {
            where: { status: 'WAITING' },
            select: { status: true },
          },
        },
        orderBy: [{ plateNumber: 'asc' }, { id: 'asc' }],
      }),
      prisma.driver.findMany({
        where: { isActive: true, deletedAt: null },
        orderBy: { id: 'asc' },
        select: { id: true },
      }),
      prisma.issueCategory.findMany({
        orderBy: { name: 'asc' },
        select: { id: true, name: true, fixHours: true },
      }),
      prisma.repairTicket.findMany({
        select: {
          id: true,
          repairNumber: true,
          garageId: true,
          repairStatus: true,
          createdAt: true,
          statusChangedAt: true,
        },
      }),
    ]);

  const garageId = new Map(
    garages
      .filter((g) => g.isActive && g.deletedAt == null)
      .map((g) => [g.name, g.id]),
  );
  const categoryByName = new Map(
    categories.map((c) => [
      c.name,
      { id: c.id, name: c.name, hours: decimalHours(c.fixHours) },
    ]),
  );
  const takenNumbers = new Set(existingTickets.map((t) => t.repairNumber));
  const activeDriverIds = new Set(drivers.map((d) => d.id));

  // Filter and sort in memory too so eligibility holds consistently against test stand-ins
  const eligibleTrucks = vehicles
    .filter(
      (v) =>
        v.isActive &&
        v.deletedAt == null &&
        v.vmmsVehicleId != null &&
        v.garage != null &&
        !(v.repairTickets ?? []).some((t) =>
          OPEN_STATUSES.includes(t.repairStatus),
        ) &&
        !(v.retirementRequests ?? []).some((r) => r.status === 'WAITING'),
    )
    .sort(
      (a, b) =>
        a.plateNumber.localeCompare(b.plateNumber) || a.id.localeCompare(b.id),
    );

  const plainMechanics = mechanics
    .filter(
      (m) => m.isActive && m.assignable && m.role === 'MECHANIC' && !isDemo(m),
    )
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

  const usedTrucks = new Set<string>();
  const findFreeTruck = (garageName: GarageName) =>
    eligibleTrucks.find(
      (v) => v.garage?.name === garageName && !usedTrucks.has(v.id),
    );

  const mechCursor = new Map<string, number>();
  const peekMechanic = (gId: string, excludeId?: string) => {
    const pool = plainMechanics.filter(
      (m) => m.garageId === gId && m.id !== excludeId,
    );
    if (!pool.length) return undefined;
    const cursor = mechCursor.get(gId) ?? 0;
    return pool[cursor % pool.length];
  };
  const consumeMechanic = (gId: string) => {
    mechCursor.set(gId, (mechCursor.get(gId) ?? 0) + 1);
  };

  let driverCursor = 0;
  const pickDriverId = (v: VehicleRow): string | null => {
    const lastDriver = (v.repairTickets ?? []).find(
      (t) => t.driverId && activeDriverIds.has(t.driverId),
    )?.driverId;
    if (lastDriver) return lastDriver;
    if (!drivers.length) return null;
    const picked = drivers[driverCursor % drivers.length].id;
    driverCursor++;
    return picked;
  };

  const tickets: Prisma.RepairTicketCreateManyInput[] = [];
  const issues: Prisma.RepairIssueCreateManyInput[] = [];
  const assignments: Prisma.TicketAssignmentCreateManyInput[] = [];
  const audits: Prisma.AuditLogCreateManyInput[] = [];

  let ticketSeq = 0;
  let issueSeq = 0;
  let assignmentSeq = 0;
  let auditSeq = 0;

  const pushAudit = (
    ticketId: string,
    at: number,
    actor: ActorCols,
    event: AuditEventData,
  ) => {
    audits.push({
      id: fixedId(4, ++auditSeq),
      repairTicketId: ticketId,
      ...actor,
      action: event.action,
      changes: event.changes,
      note: event.note,
      createdAt: new Date(at),
    });
  };

  const buildTicketAndIssue = (args: {
    seedKey: string;
    truck: VehicleRow;
    garageId: string;
    status: RepairStatus;
    issue: IssueSpec;
    createdAt: number;
    statusChangedAt: number;
    workStartedAt: number | null;
    lastActivityAt: number;
    editedAt: number;
    editedBy: ActorCols;
  }) => {
    const ticketId = fixedId(1, ++ticketSeq);
    const issueId = fixedId(2, ++issueSeq);
    const description = issueDescription(
      args.issue.category,
      args.issue.rootCause,
      args.issue.report,
      undefined,
    );
    const category = categoryByName.get(args.issue.category);
    const due = computeDueAt(
      { priority: args.issue.priority, createdAt: new Date(args.createdAt) },
      [
        {
          id: issueId,
          description,
          categoryName: category?.name ?? null,
          categoryFixHours: category?.hours ?? null,
          knowledgeEntryId: null,
          estimatedHours: null,
        },
      ],
      DUE_SETTINGS,
      new Map(),
      new Date(args.createdAt),
    );
    tickets.push({
      id: ticketId,
      repairNumber: nextRepairNumber(
        args.createdAt,
        args.seedKey,
        takenNumbers,
      ),
      repairStatus: args.status,
      priority: args.issue.priority,
      vehicleId: args.truck.id,
      driverId: pickDriverId(args.truck),
      garageId: args.garageId,
      odometer: vehicleOdometer(args.truck),
      dueAt: due.dueAt,
      dueAtSource: due.source,
      reportedByUserId: VRMS_ADMIN.id,
      reportedByName: VRMS_ADMIN.name,
      editedAt: new Date(args.editedAt),
      editedByUserId: args.editedBy.actorUserId,
      editedByName: args.editedBy.actorName,
      isLumpSum: false,
      workStartedAt:
        args.workStartedAt != null ? new Date(args.workStartedAt) : null,
      statusChangedAt: new Date(args.statusChangedAt),
      lastActivityAt: new Date(args.lastActivityAt),
      createdAt: new Date(args.createdAt),
      updatedAt: new Date(args.lastActivityAt),
      closedAt: null,
    });
    issues.push({
      id: issueId,
      repairTicketId: ticketId,
      description,
      categoryId: category?.id ?? null,
      createdAt: new Date(args.createdAt),
      updatedAt: new Date(args.createdAt),
    });
    return ticketId;
  };

  const adminActor = seedActor(VRMS_ADMIN.email);

  // ── Lent mechanics: one extra hand on each garage's Assigned showcase ticket (its late job),
  // from the next garage round (Sta. Rosa from Marikina, Marikina from Pulilan, Pulilan from Sta.
  // Rosa). The pickers then read "from Marikina" and the Team section lists them at the garage
  // they work in. No ticket of its own, so the fleet's open count stays at about a third.
  let lent = 0;
  for (const story of LENDINGS) {
    const homeGarageId = garageId.get(story.garage);
    const lenderGarageId = garageId.get(story.lender);
    const host = existingTickets
      .filter(
        (t) =>
          t.garageId === homeGarageId &&
          t.repairStatus === RepairStatus.ASSIGNED,
      )
      .sort(
        (a, b) => +a.createdAt - +b.createdAt || a.id.localeCompare(b.id),
      )[0];
    const lentMech = lenderGarageId ? peekMechanic(lenderGarageId) : undefined;
    if (!homeGarageId || !lenderGarageId || !host || !lentMech) {
      console.log(
        `  No Assigned ticket or eligible mechanic to lend from ${story.lender} to ${story.garage}; skipped.`,
      );
      continue;
    }
    consumeMechanic(lenderGarageId);
    const chiefActor = seedActor(
      CHIEF_AT[story.garage] ?? chiefOf(story.garage),
    );
    const lendAt = Math.min(
      Math.max(now - 10 * MIN, +host.statusChangedAt + MIN),
      now - 1000,
    );
    assignments.push({
      id: fixedId(3, ++assignmentSeq),
      repairTicketId: host.id,
      mechanicId: lentMech.id,
      assignedAt: new Date(lendAt),
      assignedByUserId: chiefActor.actorUserId,
      assignedByName: chiefActor.actorName,
    });
    pushAudit(
      host.id,
      lendAt,
      chiefActor,
      mechanicsChangedEvent('added', [lentMech.name]),
    );
    lent++;
  }

  // ── Moved tickets, each by the Chief of the garage it leaves, with the reason they typed
  let moved = 0;
  let holdIndex = 0;
  for (const m of MOVES) {
    const fromGarageId = garageId.get(m.from);
    const toGarageId = garageId.get(m.to);
    const truck = fromGarageId ? findFreeTruck(m.from) : undefined;
    if (!fromGarageId || !toGarageId || !truck) {
      console.log(`  No free truck at ${m.from} to move; skipped.`);
      continue;
    }

    const needsCrew = m.status !== RepairStatus.OPEN;
    const homeMech = needsCrew ? peekMechanic(fromGarageId) : undefined;
    if (needsCrew && !homeMech) {
      console.log(`  No eligible mechanic at ${m.from} to move; skipped.`);
      continue;
    }

    const chief = CHIEF_AT[m.from] ?? chiefOf(m.from);
    const chiefActor = seedActor(chief);

    if (m.status === RepairStatus.OPEN) {
      const times = openTimeline(now, lastTicketEnd(truck));
      if (!times) {
        console.log(
          `  No timeline room on ${truck.plateNumber} at ${m.from}; skipped.`,
        );
        continue;
      }
      usedTrucks.add(truck.id);
      const ticketId = buildTicketAndIssue({
        seedKey: `move:${m.from}:${m.to}`,
        truck,
        garageId: toGarageId,
        status: RepairStatus.OPEN,
        issue: m.issue,
        createdAt: times.createdAt,
        statusChangedAt: times.createdAt,
        workStartedAt: null,
        lastActivityAt: times.moveAt,
        editedAt: times.moveAt,
        editedBy: chiefActor,
      });
      pushAudit(ticketId, times.createdAt, adminActor, createdEvent());
      pushAudit(
        ticketId,
        times.moveAt,
        chiefActor,
        garageEvent(m.from, m.to, m.reason),
      );
      moved++;
      continue;
    }

    const times = onHoldTimeline(now, lastTicketEnd(truck), holdIndex++);
    if (!times) {
      console.log(
        `  No timeline room on ${truck.plateNumber} at ${m.from}; skipped.`,
      );
      continue;
    }
    usedTrucks.add(truck.id);
    consumeMechanic(fromGarageId);

    const workerActor = mechanicActor(homeMech!);
    const activityAt = times.moveAt + (m.keep ? 0 : 1);
    const ticketId = buildTicketAndIssue({
      seedKey: `move:${m.from}:${m.to}`,
      truck,
      garageId: toGarageId,
      status: m.status,
      issue: m.issue,
      createdAt: times.createdAt,
      statusChangedAt:
        m.status === RepairStatus.ON_HOLD ? times.holdAt : times.startAt,
      workStartedAt: times.startAt,
      lastActivityAt: activityAt,
      editedAt: times.moveAt,
      editedBy: chiefActor,
    });

    if (m.keep) {
      assignments.push({
        id: fixedId(3, ++assignmentSeq),
        repairTicketId: ticketId,
        mechanicId: homeMech!.id,
        assignedAt: new Date(times.assignAt),
        assignedByUserId: chiefActor.actorUserId,
        assignedByName: chiefActor.actorName,
      });
    }

    pushAudit(ticketId, times.createdAt, adminActor, createdEvent());
    pushAudit(
      ticketId,
      times.assignAt,
      chiefActor,
      mechanicsChangedEvent('added', [homeMech!.name], {
        from: RepairStatus.OPEN,
        to: RepairStatus.ASSIGNED,
      }),
    );
    pushAudit(
      ticketId,
      times.startAt,
      workerActor,
      statusEvent(RepairStatus.ASSIGNED, RepairStatus.IN_PROGRESS),
    );
    if (m.status === RepairStatus.ON_HOLD) {
      pushAudit(
        ticketId,
        times.holdAt,
        workerActor,
        statusEvent(RepairStatus.IN_PROGRESS, RepairStatus.ON_HOLD, m.holdNote),
      );
    }
    pushAudit(
      ticketId,
      times.moveAt,
      chiefActor,
      garageEvent(m.from, m.to, m.reason),
    );
    if (!m.keep) {
      pushAudit(
        ticketId,
        times.moveAt + 1,
        chiefActor,
        mechanicsChangedEvent('removed', [homeMech!.name], null, m.reason),
      );
    }
    moved++;
  }

  if (tickets.length) await prisma.repairTicket.createMany({ data: tickets });
  if (issues.length) await prisma.repairIssue.createMany({ data: issues });
  if (assignments.length) {
    await prisma.ticketAssignment.createMany({ data: assignments });
  }
  if (audits.length) await prisma.auditLog.createMany({ data: audits });

  console.log(`  ${lent} mechanics lent, ${moved} tickets moved.\n`);
}
