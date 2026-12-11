import { Prisma, PrismaClient } from '@prisma/client';
import { registerRequestPayload } from '../../src/modules/integrations/register-requests/register-requests';
import {
  repeatCategories,
  repeatRepairPayload,
  type ClosedInWindow,
} from '../../src/modules/integrations/repeat-repairs';
import { retirementRequestPayload } from '../../src/modules/integrations/retirement-requests';
import {
  auditData,
  createdEvent,
  mechanicsChangedEvent,
  retirementDecidedEvent,
  retirementRequestedEvent,
  statusEvent,
  systemActor,
} from '../../src/modules/vrms/audit-events';
import { OPEN_STATUSES } from '../../src/modules/vrms/ticket-statuses';
import { byPerson, sentDelivery } from './integrations.seed';
import { CHIEF, chiefOf, seedActor, VRMS_ADMIN } from './shared-ids';
import { DAY, HOUR, manilaDateKey, uuid } from './random';

// Spec 0029 (child 0005): the slice 2 states on top of the repair story, worked out from the
// tickets already written. It runs after the story's last draws, so the story stays the same:
// - AC-29: every repeat repair the closes made, marked and alerted as the live close does
// - AC-28: one truck closed beyond repair and waiting on VMMS, and one VMMS declined
// - AC-32: one register request waiting (VMMS has no receiver yet, so its send failed) and one
//   Ready, matched to a truck the sync brought in

const RULE = { count: 3, windowDays: 90 };

type Closed = ClosedInWindow & {
  vehicleId: string;
  vmmsVehicleId: string | null;
  categoryNames: Map<string, string>;
};

export async function seedSlice2(prisma: PrismaClient, now: number) {
  await ensureRecurringStory(prisma, now);
  await seedRepeatRepairs(prisma);
  await seedRetirements(prisma, now);
  await seedRegisterRequests(prisma, now);
}

const RECURRING_BRAKE_VISITS = [
  {
    daysAgo: 64,
    description:
      '[Brakes] Brake pad wear: Front brake pads glazed and squealing on downhill stops',
    resolutionNote:
      'Replaced front brake pads, cleaned caliper brackets and road tested.',
    hoursSpent: 3,
  },
  {
    daysAgo: 36,
    description:
      '[Brakes] Caliper sticking: Right front caliper dragging after city delivery run',
    resolutionNote:
      'Cleaned and greased caliper slide pins, bled front brake line.',
    hoursSpent: 2.5,
  },
  {
    daysAgo: 11,
    description:
      '[Brakes] Brake vibration: Pedal pulsation returning under loaded braking',
    resolutionNote:
      'Resurfaced front rotors, replaced caliper seals and bled brake circuit.',
    hoursSpent: 4,
  },
] as const;

/** A reading between the truck's tickets before and after `at`, leaving room for `left` visits. */
function odometerAt(
  readings: readonly { at: number; km: number }[],
  at: number,
  truckKm: number,
  left: number,
): number {
  const before = readings.filter((r) => r.at <= at).map((r) => r.km);
  const after = readings.filter((r) => r.at > at).map((r) => r.km);
  const upper = after.length
    ? Math.min(...after)
    : Math.max(truckKm, ...before.map((km) => km + left * 100));
  const lower = before.length
    ? Math.max(...before)
    : Math.max(0, upper - (left + 1) * 100);
  return lower + Math.round(Math.max(0, upper - lower) / (left + 1));
}

/**
 * Spec 0048 (task 10): guarantees the local seed has at least one free linked truck with a
 * recurring issue in the last 90 days whose newest closed ticket has assigned mechanics, so the
 * New ticket form's comeback card and "Did the fix that came back" badge always have real data.
 */
export async function ensureRecurringStory(prisma: PrismaClient, now: number) {
  const windowStart = new Date(now - RULE.windowDays * DAY);
  const recentClosed = await prisma.repairTicket.findMany({
    where: {
      repairStatus: 'CLOSED',
      closedAt: { gte: windowStart },
      vehicle: {
        isActive: true,
        deletedAt: null,
        vmmsVehicleId: { not: null },
        garageId: { not: null },
        repairTickets: { none: { repairStatus: { in: OPEN_STATUSES } } },
        retirementRequests: { none: { status: 'WAITING' } },
      },
    },
    orderBy: { closedAt: 'asc' },
    select: {
      id: true,
      repairNumber: true,
      closedAt: true,
      vehicleId: true,
      issues: { select: { categoryId: true } },
      assignments: { select: { mechanicId: true } },
    },
  });

  const byTruck = new Map<string, typeof recentClosed>();
  for (const t of recentClosed) {
    byTruck.set(t.vehicleId, [...(byTruck.get(t.vehicleId) ?? []), t]);
  }
  for (const list of byTruck.values()) {
    const byCat = new Map<string, typeof recentClosed>();
    for (const t of list) {
      const cats = new Set(
        t.issues
          .map((i) => i.categoryId)
          .filter((id): id is string => id !== null),
      );
      for (const cat of cats) {
        byCat.set(cat, [...(byCat.get(cat) ?? []), t]);
      }
    }
    for (const tickets of byCat.values()) {
      const last = tickets[tickets.length - 1];
      if (tickets.length >= RULE.count && last.assignments.length > 0) {
        return;
      }
    }
  }

  const [candidates, category] = await Promise.all([
    prisma.vehicle.findMany({
      where: {
        isActive: true,
        deletedAt: null,
        vmmsVehicleId: { not: null },
        garageId: { not: null },
        repairTickets: { none: { repairStatus: { in: OPEN_STATUSES } } },
        retirementRequests: { none: { status: 'WAITING' } },
      },
      orderBy: [{ plateNumber: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        odometer: true,
        garageId: true,
        garage: { select: { id: true, name: true } },
        repairTickets: {
          where: { repairStatus: { not: 'CANCELLED' } },
          orderBy: { createdAt: 'desc' },
          select: { odometer: true, driverId: true, createdAt: true },
        },
      },
    }),
    prisma.issueCategory.findFirst({
      where: { name: 'Brakes', isActive: true },
      select: { id: true },
    }),
  ]);
  if (!category || candidates.length === 0) return;

  let chosen: (typeof candidates)[number] | undefined;
  let mechanic: { id: string; name: string; authUserId: string } | undefined;
  for (const truck of candidates) {
    const chiefEmail = chiefOf(truck.garage!.name);
    const mech = await prisma.mechanic.findFirst({
      where: {
        isActive: true,
        assignable: true,
        garageId: truck.garageId!,
        email: { not: chiefEmail },
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true, authUserId: true },
    });
    if (mech) {
      chosen = truck;
      mechanic = mech;
      break;
    }
  }
  if (!chosen || !mechanic) return;

  const existingInWindow = await prisma.repairTicket.count({
    where: {
      vehicleId: chosen.id,
      repairStatus: 'CLOSED',
      closedAt: { gte: windowStart },
      issues: { some: { categoryId: category.id } },
      assignments: { some: {} },
    },
  });
  const needed = Math.max(0, RULE.count - existingInWindow);
  if (needed === 0) return;

  const driverId =
    chosen.repairTickets[0]?.driverId ??
    (
      await prisma.driver.findFirst({
        where: { isActive: true, deletedAt: null },
        orderBy: { id: 'asc' },
        select: { id: true },
      })
    )?.id ??
    null;
  const entry = await prisma.knowledgeEntry.findFirst({
    where: { categoryId: category.id, status: 'ACTIVE' },
    orderBy: { name: 'asc' },
    select: { id: true, version: true },
  });
  const chiefActor = seedActor(chiefOf(chosen.garage!.name));
  const visits = RECURRING_BRAKE_VISITS.slice(
    RECURRING_BRAKE_VISITS.length - needed,
  );
  // Readings already on the truck, so each visit's odometer sits between the tickets around it
  const readings = chosen.repairTickets.map((t) => ({
    at: t.createdAt.getTime(),
    km: t.odometer,
  }));

  for (const [idx, visit] of visits.entries()) {
    const ticketId = uuid();
    const createdAtMs = now - visit.daysAgo * DAY;
    const assignedAtMs = createdAtMs + HOUR;
    const startedAtMs = createdAtMs + 2 * HOUR;
    const closedAtMs = startedAtMs + Math.round(visit.hoursSpent * HOUR);
    const dueAt = new Date(createdAtMs + 24 * HOUR);
    const km = odometerAt(
      readings,
      createdAtMs,
      chosen.odometer,
      visits.length - idx,
    );
    readings.push({ at: createdAtMs, km });
    const closingKm = Math.min(
      km + 6,
      ...readings.filter((r) => r.at > createdAtMs).map((r) => r.km),
    );
    const repairNumber = `REP-${manilaDateKey(createdAtMs)}-${ticketId.slice(0, 4).toUpperCase()}`;

    await prisma.repairTicket.create({
      data: {
        id: ticketId,
        repairNumber,
        repairStatus: 'CLOSED',
        priority: 'HIGH',
        vehicleId: chosen.id,
        driverId,
        garageId: chosen.garageId!,
        odometer: km,
        closingOdometer: Math.max(km, closingKm),
        accountType: 'ONLINE',
        reportedByUserId: VRMS_ADMIN.id,
        reportedByName: VRMS_ADMIN.name,
        verifiedByUserId: chiefActor.actorUserId,
        verifiedByName: chiefActor.actorName,
        verifiedAt: new Date(closedAtMs),
        dueAt,
        dueAtSource: 'PRIORITY',
        workStartedAt: new Date(startedAtMs),
        statusChangedAt: new Date(closedAtMs),
        lastActivityAt: new Date(closedAtMs),
        createdAt: new Date(createdAtMs),
        updatedAt: new Date(closedAtMs),
        closedAt: new Date(closedAtMs),
        issues: {
          create: [
            {
              categoryId: category.id,
              knowledgeEntryId: entry?.id ?? null,
              knowledgeVersion: entry?.version ?? null,
              description: visit.description,
              resolutionNote: visit.resolutionNote,
              hoursSpent: visit.hoursSpent,
              followedKnownFix: entry ? true : null,
              resolvedAt: new Date(closedAtMs - 15 * 60_000),
            },
          ],
        },
        assignments: {
          create: [
            {
              mechanicId: mechanic.id,
              assignedAt: new Date(assignedAtMs),
              assignedByUserId: chiefActor.actorUserId,
              assignedByName: chiefActor.actorName,
            },
          ],
        },
        auditLogs: {
          create: [
            {
              ...seedActor(VRMS_ADMIN.email),
              ...createdEvent(),
              createdAt: new Date(createdAtMs),
            },
            {
              ...chiefActor,
              ...mechanicsChangedEvent('added', [mechanic.name], {
                from: 'OPEN',
                to: 'ASSIGNED',
              }),
              createdAt: new Date(assignedAtMs),
            },
            {
              ...seedActor(VRMS_ADMIN.email),
              ...statusEvent('ASSIGNED', 'IN_PROGRESS'),
              createdAt: new Date(startedAtMs),
            },
            {
              ...seedActor(VRMS_ADMIN.email),
              ...statusEvent('IN_PROGRESS', 'FOR_VERIFICATION'),
              createdAt: new Date(closedAtMs - 10 * 60_000),
            },
            {
              ...chiefActor,
              ...statusEvent('FOR_VERIFICATION', 'CLOSED'),
              createdAt: new Date(closedAtMs),
            },
          ],
        },
      },
    });
  }
}

async function seedRepeatRepairs(prisma: PrismaClient) {
  const rows = await prisma.repairTicket.findMany({
    where: { repairStatus: 'CLOSED', closedAt: { not: null } },
    orderBy: { closedAt: 'asc' },
    select: {
      id: true,
      repairNumber: true,
      closedAt: true,
      vehicleId: true,
      vehicle: { select: { vmmsVehicleId: true } },
      issues: { select: { category: { select: { id: true, name: true } } } },
    },
  });
  const closed: Closed[] = rows.map((t) => {
    const categoryNames = new Map<string, string>(
      t.issues.flatMap((i): [string, string][] =>
        i.category ? [[i.category.id, i.category.name]] : [],
      ),
    );
    return {
      id: t.id,
      repairNumber: t.repairNumber,
      closedAt: t.closedAt!,
      categoryIds: [...categoryNames.keys()],
      vehicleId: t.vehicleId,
      vmmsVehicleId: t.vehicle.vmmsVehicleId,
      categoryNames,
    };
  });

  const marked: string[] = [];
  const alerts: Prisma.RepeatAlertCreateManyInput[] = [];
  const deliveries: Prisma.DeliveryCreateManyInput[] = [];
  // The last alert per truck and category, as the live check reads it
  const lastSent = new Map<string, number>();
  for (const ticket of closed) {
    const at = ticket.closedAt.getTime();
    const windowStart = at - RULE.windowDays * DAY;
    const window = closed.filter(
      (t) =>
        t.vehicleId === ticket.vehicleId &&
        t.closedAt.getTime() >= windowStart &&
        t.closedAt.getTime() <= at,
    );
    const hits = repeatCategories(ticket.categoryIds, window, RULE.count);
    if (!hits.size) continue;
    marked.push(ticket.id);
    for (const [categoryId, tickets] of hits) {
      const key = `${ticket.vehicleId}:${categoryId}`;
      if ((lastSent.get(key) ?? -Infinity) >= windowStart) continue;
      lastSent.set(key, at);
      alerts.push({
        id: uuid(),
        vehicleId: ticket.vehicleId,
        categoryId,
        repairTicketIds: tickets.map((t) => t.id),
        windowStart: new Date(windowStart),
        sentAt: new Date(at),
      });
      if (!ticket.vmmsVehicleId) continue;
      deliveries.push(
        sentDelivery(
          'VMMS',
          'REPEAT_REPAIR',
          repeatRepairPayload({
            vmmsVehicleId: ticket.vmmsVehicleId,
            category: ticket.categoryNames.get(categoryId)!,
            repairTicketNumbers: tickets.map((t) => t.repairNumber),
            windowDays: RULE.windowDays,
            occurredAt: ticket.closedAt,
          }),
          at,
          {},
        ),
      );
    }
  }
  await prisma.repairTicket.updateMany({
    where: { id: { in: marked } },
    data: { isRepeatRepair: true },
  });
  await prisma.repeatAlert.createMany({ data: alerts });
  await prisma.delivery.createMany({ data: deliveries });
  console.log(
    `  Recurring issues: ${marked.length} ticket(s) marked, ${alerts.length} alert(s) sent to VMMS`,
  );
}

/**
 * Two trucks whose newest ticket is closed: the most recent close waits on VMMS (the truck takes
 * no new ticket until VMMS answers); an older one whose truck has an open ticket since was
 * declined, and that open ticket is its follow up.
 */
async function seedRetirements(prisma: PrismaClient, now: number) {
  const tickets = await prisma.repairTicket.findMany({
    where: {
      vehicle: {
        vmmsVehicleId: { not: null },
        isActive: true,
        // A truck with a waiting referral stays free to open a ticket from it in the demo
        referrals: { none: { status: 'WAITING' } },
      },
    },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      repairNumber: true,
      repairStatus: true,
      vehicleId: true,
      closedAt: true,
      createdAt: true,
      previousTicketId: true,
      vehicle: { select: { vmmsVehicleId: true, plateNumber: true } },
    },
  });
  const byTruck = new Map<string, typeof tickets>();
  for (const t of tickets) {
    byTruck.set(t.vehicleId, [...(byTruck.get(t.vehicleId) ?? []), t]);
  }
  const trucks = [...byTruck.values()];
  // Waiting: the newest ticket is closed, within the last month
  const waiting = trucks
    .filter(
      (list) =>
        list[0].repairStatus === 'CLOSED' &&
        now - +list[0].closedAt! < 30 * DAY,
    )
    .map((list) => list[0])
    .sort((a, b) => +b.closedAt! - +a.closedAt!)[0];
  // Declined: the newest ticket is open, the one before it closed
  const declinedPair = trucks
    .filter(
      (list) =>
        list.length > 1 &&
        OPEN_STATUSES.includes(list[0].repairStatus) &&
        list[1].repairStatus === 'CLOSED' &&
        list[0].vehicleId !== waiting?.vehicleId,
    )
    .map((list) => [list[1], list[0]] as const)[0];

  const audits: Prisma.AuditLogCreateManyInput[] = [];
  const deliveries: Prisma.DeliveryCreateManyInput[] = [];
  const ask = async (
    ticket: (typeof tickets)[number],
    reason: string,
    estimatedRepairCost: number,
    decision?: {
      at: number;
      reason: string;
      followUp: (typeof tickets)[number];
    },
  ) => {
    const at = +ticket.closedAt! + 1;
    const id = uuid();
    await prisma.repairTicket.update({
      where: { id: ticket.id },
      data: { closeOutcome: 'BEYOND_REPAIR' },
    });
    await prisma.retirementRequest.create({
      data: {
        id,
        repairTicketId: ticket.id,
        vehicleId: ticket.vehicleId,
        reason,
        estimatedRepairCost,
        status: decision ? 'DECLINED' : 'WAITING',
        requestedByUserId: VRMS_ADMIN.id,
        requestedByName: VRMS_ADMIN.name,
        decisionReason: decision?.reason ?? null,
        decidedAt: decision ? new Date(decision.at) : null,
        decisionEventId: decision ? uuid() : null,
        createdAt: new Date(at),
      },
    });
    audits.push(
      byPerson(
        ticket.id,
        VRMS_ADMIN.email,
        retirementRequestedEvent(reason),
        at,
      ),
    );
    deliveries.push(
      sentDelivery(
        'VMMS',
        'RETIREMENT_REQUEST',
        retirementRequestPayload({
          requestId: id,
          vmmsVehicleId: ticket.vehicle.vmmsVehicleId!,
          repairTicketId: ticket.id,
          repairTicketNumber: ticket.repairNumber,
          reason,
          estimatedRepairCost,
          occurredAt: new Date(at),
        }),
        at,
        { repairTicketId: ticket.id, retirementRequestId: id },
      ),
    );
    if (!decision) return;
    await prisma.repairTicket.update({
      where: { id: decision.followUp.id },
      data: { previousTicketId: ticket.id },
    });
    audits.push({
      id: uuid(),
      repairTicketId: ticket.id,
      ...auditData(
        systemActor('VMMS'),
        retirementDecidedEvent(
          'DECLINED',
          decision.reason,
          decision.followUp.repairNumber,
        ),
        new Date(decision.at),
      ),
    });
  };

  if (waiting) {
    await ask(
      waiting,
      'Frame rail cracked behind the cab on both sides; the welder says a repair would not pass the LTO inspection',
      // A new chassis section, fitted, at an outside body shop
      420_000,
    );
  }
  if (declinedPair) {
    const [old, followUp] = declinedPair;
    // VMMS's answer opened the follow up a minute later
    const at = +followUp.createdAt - 60_000;
    await ask(
      old,
      'Engine block scored after the overheating; a rebuild costs more than the truck is worth',
      // A full rebuild with new liners and pistons; VMMS chose a surplus engine instead
      385_000,
      {
        at: Math.max(at, +old.closedAt! + 2),
        reason:
          'Fleet plan keeps this unit until March; source a surplus engine instead',
        followUp,
      },
    );
  }
  await prisma.auditLog.createMany({ data: audits });
  await prisma.delivery.createMany({ data: deliveries });
  console.log(
    `  Retirement requests: ${waiting ? 1 : 0} waiting on VMMS, ${declinedPair ? 1 : 0} declined`,
  );
}

async function seedRegisterRequests(prisma: PrismaClient, now: number) {
  const [garage, ready] = await Promise.all([
    prisma.garage.findFirst({
      where: { vmmsGarageId: { not: null } },
      orderBy: { name: 'asc' },
      select: { id: true, vmmsGarageId: true },
    }),
    // A truck the sync brought in after a request asked for it: the newest one
    prisma.vehicle.findFirst({
      where: { vmmsVehicleId: { not: null }, isActive: true },
      orderBy: { createdAt: 'desc' },
      select: { id: true, plateNumber: true, model: true },
    }),
  ]);
  const chief = CHIEF;
  const waitingAt = now - 3 * HOUR;
  const waitingId = uuid();
  const waiting = {
    plateNumber: 'NHQ 3317',
    model: 'Isuzu NQR 4x2',
    note: 'Leased unit towed in from the Sta. Rosa branch; not in the fleet list yet',
  };
  await prisma.registerRequest.create({
    data: {
      id: waitingId,
      ...waiting,
      garageId: garage?.id ?? null,
      requestedByUserId: chief.id,
      requestedByName: chief.name,
      createdAt: new Date(waitingAt),
    },
  });
  // VMMS has no receiver yet: a 404 is final, so the first send failed and waits for a retry by
  // hand from the deliveries list
  const failedAt = new Date(waitingAt + 30_000);
  const deliveryId = uuid();
  await prisma.delivery.create({
    data: {
      id: deliveryId,
      target: 'VMMS',
      kind: 'REGISTER_REQUEST',
      payload: {
        ...registerRequestPayload({
          requestId: waitingId,
          ...waiting,
          vmmsGarageId: garage?.vmmsGarageId ?? null,
          requestedByName: chief.name,
          occurredAt: new Date(waitingAt),
        }),
        eventId: deliveryId,
        eventVersion: 1,
      },
      status: 'FAILED',
      attempts: 1,
      firstAttemptAt: failedAt,
      lastAttemptAt: failedAt,
      lastStatusCode: 404,
      lastError:
        'Cannot POST /vmms/integrations/vrms/vehicle-register-requests',
      nextAttemptAt: failedAt,
      createdAt: new Date(waitingAt),
      registerRequestId: waitingId,
    },
  });

  let readyCount = 0;
  if (ready) {
    const at = now - 9 * DAY;
    await prisma.registerRequest.create({
      data: {
        plateNumber: ready.plateNumber,
        model: ready.model,
        garageId: garage?.id ?? null,
        note: 'New unit from the dealer; first PMS due',
        requestedByUserId: VRMS_ADMIN.id,
        requestedByName: VRMS_ADMIN.name,
        status: 'READY',
        vehicleId: ready.id,
        readyAt: new Date(at + 2 * DAY),
        createdAt: new Date(at),
      },
    });
    readyCount = 1;
  }
  console.log(
    `  Register requests: 1 waiting (send failed, VMMS has no receiver yet), ${readyCount} ready`,
  );
}
