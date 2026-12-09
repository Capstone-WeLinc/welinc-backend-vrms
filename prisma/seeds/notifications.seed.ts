import { Prisma, PrismaClient, RepairStatus } from '@prisma/client';
import {
  clip,
  MESSAGE_MAX,
  NOTIFICATION_CATALOG,
  NotificationData,
  NotificationType,
  TITLE_MAX,
} from '../../src/modules/notifications/notification-catalog';
import { actorRoleName } from '../../src/modules/notifications/actor-role-name';
import {
  isFinished,
  STATUS_LABELS,
} from '../../src/modules/vrms/ticket-statuses';
import { dueSoonAt } from '../../src/modules/vrms/due-dates';
import { around, random, uuid } from './random';

// Spec 0031, AC-29: the bell items the seed people would really have, matching the seeded
// tickets, written directly (no notify(), no email, no stream). Older items are read, the last
// few days' items on open tickets are mostly unread.

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Older items are left out, as retention would have deleted most of them. */
const KEEP_DAYS = 45;
/** Items newer than this are often still unread: most on open tickets, half on finished ones. */
const FRESH_DAYS = 3;
/** The API writes a priority edit's recomputed date 1 ms after it (stampedAt): one action. */
const SAME_ACTION_MS = 5;

type Row = Prisma.NotificationCreateManyInput;

function item(
  type: NotificationType,
  at: Date,
  recipientUserId: string,
  actor: { userId: string | null; name: string },
  data: NotificationData,
  ticketId: string | null,
  readAt: Date | null,
): Row {
  const entry = NOTIFICATION_CATALOG[type];
  const text = entry.text(data, actor.name);
  return {
    id: uuid(),
    recipientUserId,
    type,
    category: entry.category,
    severity: entry.severity(data),
    title: clip(text.title, TITLE_MAX),
    message: clip(text.message, MESSAGE_MAX),
    data,
    actorUserId: actor.userId,
    actorName: actor.name,
    targetType: entry.target,
    targetId: ticketId,
    repairTicketId: ticketId,
    inApp: true,
    readAt,
    createdAt: at,
  };
}

/** When the person would have opened it: minutes to hours later, never in the future. */
function readTime(at: Date, now: number, unreadChance: number): Date | null {
  if (random() < unreadChance) return null;
  const t = Math.min(at.getTime() + around(0.1, 6) * HOUR, now - 60_000);
  return new Date(Math.max(t, at.getTime()));
}

type Actor = { userId: string | null; name: string };
type TicketInfo = {
  id: string;
  repairNumber: string;
  repairStatus: Parameters<typeof isFinished>[0];
  createdAt: Date;
  dueAt: Date | null;
  priority: string;
  plate: string;
  issue: string | null;
  /** Active mechanics on the ticket (the seed never changes a ticket's mechanics later). */
  mechanics: string[];
  garageId: string;
};

const VRMS: Actor = { userId: null, name: 'VRMS' };

/**
 * AC-29: the bell items the seed people would really have, projected from the seeded history so
 * every item matches a change on a seeded ticket: assignments, status moves (verify requested,
 * verified, cancelled, sent back), edits to priority, due date and mechanics, referrals and
 * expedite requests, and today's Due soon and overdue tickets. A type whose history the seed
 * doesn't hold gets no items until the repair seed writes that history.
 */
export async function seedNotifications(prisma: PrismaClient, now: number) {
  const since = new Date(now - KEEP_DAYS * DAY);
  const tickets = await loadTickets(prisma);
  const verifiers = await holders(prisma, 'ticket.verify');
  const responders = await holders(prisma, 'integration.respond');
  const reach = await garageReach(prisma);
  const dueSoonHours = await settingNumber(
    prisma,
    'tickets.due_soon_hours',
    24,
  );

  const roleOf = await actorRoles(prisma);
  /** As the API names it: a person by role, anything else by the system. */
  const named = ({ userId, name }: Actor): Actor => ({
    userId,
    name: userId
      ? roleOf(userId)
      : name === 'VMMS' || name === 'BMS'
        ? name
        : 'VRMS',
  });

  const rows: Row[] = [];
  const add = (
    type: NotificationType,
    at: Date,
    recipients: string[],
    actor: Actor,
    ticket: TicketInfo | null,
    extra: NotificationData = {},
    target: string | null = ticket?.id ?? null,
  ) => {
    const fresh = now - at.getTime() < FRESH_DAYS * DAY;
    const unreadChance = !fresh
      ? 0
      : ticket && isFinished(ticket.repairStatus)
        ? 0.5
        : 0.8;
    const data: NotificationData = ticket
      ? {
          repairNumber: ticket.repairNumber,
          plate: ticket.plate,
          issue: ticket.issue,
          priority: ticket.priority,
          ...extra,
        }
      : extra;
    for (const userId of new Set(recipients)) {
      // AC-2: nobody hears of their own action
      if (actor.userId && userId === actor.userId) continue;
      const row = item(
        type,
        at,
        userId,
        named(actor),
        data,
        ticket?.id ?? null,
        readTime(at, now, unreadChance),
      );
      rows.push({ ...row, targetId: target });
    }
  };

  // ticket.assigned: every seeded assignment someone made
  const assignments = await prisma.ticketAssignment.findMany({
    where: { assignedAt: { gte: since }, mechanic: { isActive: true } },
    select: {
      repairTicketId: true,
      assignedAt: true,
      assignedByUserId: true,
      assignedByName: true,
      mechanic: { select: { authUserId: true } },
    },
  });
  for (const a of assignments) {
    if (!a.assignedByUserId) continue;
    add(
      'ticket.assigned',
      a.assignedAt,
      [a.mechanic.authUserId],
      { userId: a.assignedByUserId, name: a.assignedByName ?? 'VRMS' },
      tickets.get(a.repairTicketId) ?? null,
    );
  }

  // Status moves, priority and due date edits, and mechanics removed, from the audit trail
  const audit = await prisma.auditLog.findMany({
    where: {
      createdAt: { gte: since },
      repairTicketId: { not: null },
      action: {
        in: [
          'STATUS_CHANGE',
          'STATUS_OVERRIDE',
          'TICKET_EDITED',
          'MECHANIC_UNASSIGNED',
          'OUTSOURCE_APPROVED',
          'OUTSOURCE_RETURNED',
        ],
      },
    },
    select: {
      repairTicketId: true,
      actorUserId: true,
      actorName: true,
      action: true,
      changes: true,
      note: true,
      createdAt: true,
    },
  });
  // The shop job's sender and closer, who hear how the approval went (spec 0038, 0004 AC-46)
  const jobs = await prisma.outsourcedJob.findMany({
    select: {
      repairTicketId: true,
      shopName: true,
      sentByUserId: true,
      closedByUserId: true,
      sequence: true,
    },
    orderBy: { sequence: 'asc' },
  });
  const jobOf = new Map(jobs.map((j) => [j.repairTicketId, j]));
  type Change = { field: string; before: string | null; after: string | null };
  const changesOf = (row: (typeof audit)[number]) =>
    (row.changes ?? []) as Change[];
  // AC-31: a priority edit and the date it moved are one action, so one item
  const priorityAt = new Map<string, number[]>();
  for (const row of audit) {
    if (changesOf(row).some((c) => c.field === 'priority')) {
      const list = priorityAt.get(row.repairTicketId!) ?? [];
      list.push(row.createdAt.getTime());
      priorityAt.set(row.repairTicketId!, list);
    }
  }
  const sameAction = (ticketId: string, dueRowAt: number) =>
    (priorityAt.get(ticketId) ?? []).some(
      (t) => dueRowAt >= t && dueRowAt - t <= SAME_ACTION_MS,
    );
  const dueRowAfter = (ticketId: string, at: number) =>
    audit.find(
      (r) =>
        r.repairTicketId === ticketId &&
        r.createdAt.getTime() > at &&
        r.createdAt.getTime() - at <= SAME_ACTION_MS &&
        changesOf(r).some((c) => c.field === 'dueAt'),
    );
  for (const row of audit) {
    const ticket = tickets.get(row.repairTicketId!);
    if (!ticket) continue;
    const actor: Actor = row.actorUserId
      ? { userId: row.actorUserId, name: row.actorName ?? 'VRMS' }
      : { userId: null, name: row.actorName ?? 'VRMS' };
    const changes = changesOf(row);
    const change = (field: string) => changes.find((c) => c.field === field);
    const at = row.createdAt;
    if (
      row.action === 'OUTSOURCE_APPROVED' ||
      row.action === 'OUTSOURCE_RETURNED'
    ) {
      const job = jobOf.get(ticket.id);
      if (!job) continue;
      const closer = job.closedByUserId ? [job.closedByUserId] : [];
      if (row.action === 'OUTSOURCE_APPROVED') {
        add(
          'outsource.approved',
          at,
          [...closer, job.sentByUserId],
          actor,
          ticket,
          { shop: job.shopName },
        );
      } else {
        add('outsource.returned', at, closer, actor, ticket, {
          shop: job.shopName,
          reason: clip(row.note),
        });
      }
    } else if (row.action === 'STATUS_OVERRIDE') {
      const status = change('repairStatus');
      if (!status?.before || !status.after) continue;
      const data = {
        from: STATUS_LABELS[status.before as RepairStatus],
        to: STATUS_LABELS[status.after as RepairStatus],
        reason: clip(row.note),
      };
      add(
        'ticket.status_overridden',
        at,
        ticket.mechanics,
        actor,
        ticket,
        data,
      );
      if (
        status.before === 'FOR_VERIFICATION' ||
        status.after === 'FOR_VERIFICATION'
      ) {
        add(
          'ticket.override_verification',
          at,
          reach(verifiers, ticket.garageId),
          actor,
          ticket,
          data,
        );
      }
    } else if (row.action === 'STATUS_CHANGE') {
      const status = change('repairStatus');
      if (!status) continue;
      if (
        status.before === 'FOR_VERIFICATION' &&
        status.after === 'IN_PROGRESS'
      ) {
        add('ticket.sent_back', at, ticket.mechanics, actor, ticket, {
          remarks: clip(row.note),
        });
      } else if (status.after === 'FOR_VERIFICATION') {
        add(
          'ticket.verify_requested',
          at,
          reach(verifiers, ticket.garageId),
          actor,
          ticket,
        );
      } else if (status.after === 'CLOSED') {
        add('ticket.verified', at, ticket.mechanics, actor, ticket);
      } else if (status.after === 'CANCELLED') {
        add('ticket.cancelled', at, ticket.mechanics, actor, ticket, {
          reason: clip(row.note),
        });
      }
    } else if (row.action === 'MECHANIC_UNASSIGNED') {
      // Only a person's edit: a release by the directory reaches someone who has left
      if (!row.actorUserId) continue;
      const names = changes
        .filter((c) => c.field === 'mechanic')
        .map((c) => c.before);
      const removed = await prisma.mechanic.findMany({
        where: {
          name: { in: names.filter((n): n is string => !!n) },
          isActive: true,
        },
        select: { authUserId: true },
      });
      add(
        'ticket.unassigned',
        at,
        removed.map((m) => m.authUserId),
        actor,
        ticket,
      );
    } else {
      // AC-31: a priority change names the date changed with it, as one item
      const priority = change('priority');
      const dueRow = priority ? dueRowAfter(ticket.id, at.getTime()) : null;
      const due =
        change('dueAt') ??
        (dueRow
          ? changesOf(dueRow).find((c) => c.field === 'dueAt')
          : undefined);
      if (priority) {
        add('ticket.priority_changed', at, ticket.mechanics, actor, ticket, {
          priority: priority.after,
          oldPriority: priority.before,
          ...(due?.after ? { dueAt: due.after } : {}),
        });
      } else if (
        due?.before &&
        due.after &&
        !sameAction(ticket.id, at.getTime())
      ) {
        add('ticket.due_changed', at, ticket.mechanics, actor, ticket, {
          dueAt: due.after,
          oldDueAt: due.before,
        });
      }
    }
  }

  // Handoff requests (spec 0034): whoever assigns hears of one, the requester of the answer
  const assigners = await holders(prisma, 'ticket.assign');
  const transfers = await prisma.transferRequest.findMany({
    where: { createdAt: { gte: since } },
    include: { reason: true, replacementMechanic: true },
  });
  for (const t of transfers) {
    const ticket = tickets.get(t.repairTicketId) ?? null;
    add(
      'transfer.requested',
      t.createdAt,
      assigners,
      { userId: t.requestedByUserId, name: t.requestedByName },
      ticket,
      { reason: t.reason.name },
    );
    if (!t.decidedAt) continue;
    const by = { userId: t.decidedByUserId, name: t.decidedByName ?? 'VRMS' };
    if (t.status === 'APPROVED') {
      add('transfer.approved', t.decidedAt, [t.requestedByUserId], by, ticket, {
        replacement: t.replacementMechanic?.name ?? null,
      });
    } else if (t.status === 'REJECTED') {
      add('transfer.rejected', t.decidedAt, [t.requestedByUserId], by, ticket, {
        reason: clip(t.decisionReason),
      });
    }
  }

  // Referrals from VMMS and expedite requests from BMS
  const referrals = await prisma.referral.findMany({
    where: { receivedAt: { gte: since } },
    select: {
      id: true,
      vehiclePlate: true,
      workOrderNumber: true,
      findings: true,
      receivedAt: true,
      vehicle: { select: { garageId: true } },
    },
  });
  for (const r of referrals) {
    add(
      'referral.received',
      r.receivedAt,
      // Spec 0046, AC-20: a referral reaches its truck's garage
      reach(responders, r.vehicle.garageId),
      { userId: null, name: 'VMMS' },
      null,
      {
        plate: r.vehiclePlate,
        woNumber: r.workOrderNumber,
        findingsCount: Array.isArray(r.findings) ? r.findings.length : 0,
      },
      r.id,
    );
  }
  const expedites = await prisma.expediteRequest.findMany({
    where: { receivedAt: { gte: since } },
    select: {
      repairTicketId: true,
      jobOrderNumber: true,
      reason: true,
      receivedAt: true,
    },
  });
  for (const e of expedites) {
    add(
      'expedite.received',
      e.receivedAt,
      reach(responders, tickets.get(e.repairTicketId)?.garageId ?? null),
      { userId: null, name: 'BMS' },
      tickets.get(e.repairTicketId) ?? null,
      { joNumber: e.jobOrderNumber, reason: clip(e.reason) },
    );
  }

  // Today's Due soon and overdue tickets, alerted by the job when they crossed the line
  for (const ticket of tickets.values()) {
    if (!ticket.dueAt || isFinished(ticket.repairStatus)) continue;
    const soon = dueSoonAt(ticket, dueSoonHours);
    const dueAt = ticket.dueAt.toISOString();
    if (soon && soon.getTime() <= now && soon.getTime() >= since.getTime()) {
      add('ticket.due_soon', soon, ticket.mechanics, VRMS, ticket, { dueAt });
    }
    if (
      ticket.dueAt.getTime() < now &&
      ticket.dueAt.getTime() >= since.getTime()
    ) {
      add(
        'ticket.overdue',
        ticket.dueAt,
        [...ticket.mechanics, ...reach(verifiers, ticket.garageId)],
        VRMS,
        ticket,
        { dueAt },
      );
    }
  }

  // AC-29: every type in both states, whatever the dice gave this run. Someone not opening the
  // newest item of a type yet, or having opened the oldest, is still a real inbox.
  for (const type of new Set(rows.map((r) => r.type))) {
    const ofType = rows
      .filter((r) => r.type === type)
      .sort((a, b) => +(a.createdAt as Date) - +(b.createdAt as Date));
    if (ofType.length < 2) continue;
    if (ofType.every((r) => r.readAt)) ofType[ofType.length - 1].readAt = null;
    if (ofType.every((r) => !r.readAt)) {
      const at = +(ofType[0].createdAt as Date);
      ofType[0].readAt = new Date(Math.min(at + HOUR, now - 60_000));
    }
  }

  await prisma.notification.deleteMany({});
  await prisma.notificationPreference.deleteMany({});
  for (let i = 0; i < rows.length; i += 500) {
    await prisma.notification.createMany({ data: rows.slice(i, i + 500) });
  }
  const markers = await stampAlertMarkers(prisma);
  const types = new Set(rows.map((r) => r.type));
  console.log(
    `Notifications: ${rows.length} (${rows.filter((r) => !r.readAt).length} unread, ${types.size} types); alert markers stamped on ${markers} tickets`,
  );
}

async function loadTickets(
  prisma: PrismaClient,
): Promise<Map<string, TicketInfo>> {
  const rows = await prisma.repairTicket.findMany({
    select: {
      id: true,
      repairNumber: true,
      repairStatus: true,
      createdAt: true,
      dueAt: true,
      priority: true,
      garageId: true,
      vehicle: { select: { plateNumber: true } },
      issues: {
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 1,
        select: { category: { select: { name: true } } },
      },
      assignments: {
        where: { mechanic: { isActive: true } },
        select: { mechanic: { select: { authUserId: true } } },
      },
    },
  });
  return new Map(
    rows.map((t) => [
      t.id,
      {
        id: t.id,
        repairNumber: t.repairNumber,
        repairStatus: t.repairStatus,
        createdAt: t.createdAt,
        dueAt: t.dueAt,
        priority: t.priority,
        plate: t.vehicle.plateNumber,
        issue: t.issues[0]?.category?.name ?? null,
        mechanics: t.assignments.map((a) => a.mechanic.authUserId),
        garageId: t.garageId,
      },
    ]),
  );
}

/**
 * Spec 0046, AC-20: who of `people` a notice by permission reaches at a garage: holders of
 * garages.all through any role, and anyone given that garage. With garages.all not yet synced
 * nobody is limited, as in the API.
 */
async function garageReach(
  prisma: PrismaClient,
): Promise<(people: string[], garageId: string | null) => string[]> {
  const allRoles = await prisma.rolePermission.findMany({
    where: { permission: 'garages.all', allowed: true },
    select: { role: true },
  });
  if (!allRoles.length) return (people) => people;
  const roles = new Set(allRoles.map((r) => r.role));
  const [everywhere, given] = await Promise.all([
    prisma.vrmsPerson.findMany({
      where: { roles: { hasSome: [...roles] } },
      select: { authUserId: true },
    }),
    prisma.personGarage.findMany({
      select: { authUserId: true, garageId: true },
    }),
  ]);
  const all = new Set(everywhere.map((p) => p.authUserId));
  const at = new Set(given.map((g) => `${g.authUserId}|${g.garageId}`));
  return (people, garageId) =>
    people.filter(
      (id) => all.has(id) || (garageId !== null && at.has(`${id}|${garageId}`)),
    );
}

/** AC-3: the active VRMS people whose roles hold the key in the seeded matrix. */
async function holders(prisma: PrismaClient, key: string): Promise<string[]> {
  const roles = await prisma.rolePermission.findMany({
    where: { permission: key, allowed: true },
    select: { role: true },
  });
  if (!roles.length) return [];
  const people = await prisma.vrmsPerson.findMany({
    where: {
      isActive: true,
      deleted: false,
      roles: { hasSome: roles.map((r) => r.role) },
    },
    select: { authUserId: true },
  });
  return people.map((p) => p.authUserId);
}

/**
 * Each person's role in words. Someone who lost VRMS access has no role left on the people copy,
 * so their mechanic row's last role stands in.
 */
async function actorRoles(
  prisma: PrismaClient,
): Promise<(userId: string) => string> {
  const people = await prisma.vrmsPerson.findMany({
    select: { authUserId: true, roles: true },
  });
  const mechanics = await prisma.mechanic.findMany({
    select: { authUserId: true, role: true },
  });
  const granted = await prisma.rolePermission.findMany({
    where: { allowed: true },
    select: { role: true },
  });
  const weights = new Map<string, number>();
  for (const { role } of granted) {
    weights.set(role, (weights.get(role) ?? 0) + 1);
  }
  const roles = new Map<string, string[]>();
  for (const m of mechanics) {
    if (m.role) roles.set(m.authUserId, [m.role]);
  }
  for (const p of people) {
    if (p.roles.length) roles.set(p.authUserId, p.roles);
  }
  return (userId) => actorRoleName(roles.get(userId) ?? [], weights);
}

async function settingNumber(
  prisma: PrismaClient,
  key: string,
  fallback: number,
) {
  const row = await prisma.appSetting.findUnique({ where: { key } });
  const value = Number(row?.value);
  return Number.isFinite(value) && row ? value : fallback;
}

/**
 * AC-29: seeded tickets already Due soon or overdue count as alerted, so the timed job's first run
 * doesn't alert (or email) seed people. The same rule as the migration and dueSoonAt().
 */
async function stampAlertMarkers(prisma: PrismaClient): Promise<number> {
  return prisma.$executeRaw`
    WITH s AS (
      SELECT COALESCE(
        (SELECT ("value" #>> '{}')::numeric FROM "app_settings" WHERE "key" = 'tickets.due_soon_hours'),
        24
      ) AS hours
    )
    UPDATE "repair_tickets" AS t
    SET "due_soon_alerted_for" = t."due_at",
        "overdue_alerted_for" = CASE WHEN t."due_at" <= now() THEN t."due_at" END
    FROM s
    WHERE t."due_at" IS NOT NULL
      AND t."repair_status" NOT IN ('CLOSED', 'CANCELLED')
      AND now() >= t."due_at" - LEAST(
        s.hours * interval '1 hour',
        GREATEST((t."due_at" - t."created_at") / 2, interval '0')
      )`;
}
