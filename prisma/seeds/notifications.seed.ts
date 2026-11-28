import { Prisma, PrismaClient } from '@prisma/client';
import {
  clip,
  MESSAGE_MAX,
  NOTIFICATION_CATALOG,
  NotificationData,
  NotificationType,
  TITLE_MAX,
} from '../../src/modules/notifications/notification-catalog';
import { isFinished } from '../../src/modules/vrms/ticket-statuses';
import { around, random, uuid } from './random';

// Spec 0031, AC-29: the bell items the seed people would really have, matching the seeded
// tickets, written directly (no notify(), no email, no stream). Older items are read, the last
// few days' items on open tickets are mostly unread.

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Older items are left out, as retention would have deleted most of them. */
const KEEP_DAYS = 45;
/** Items on open tickets newer than this are unread about four times in five. */
const FRESH_DAYS = 3;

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
function readTime(at: Date, now: number, fresh: boolean): Date | null {
  if (fresh && random() < 0.8) return null;
  const t = Math.min(at.getTime() + around(0.1, 6) * HOUR, now - 60_000);
  return new Date(Math.max(t, at.getTime()));
}

export async function seedNotifications(prisma: PrismaClient, now: number) {
  const since = new Date(now - KEEP_DAYS * DAY);
  const assignments = await prisma.ticketAssignment.findMany({
    where: { assignedAt: { gte: since }, mechanic: { isActive: true } },
    select: {
      assignedAt: true,
      assignedByUserId: true,
      assignedByName: true,
      mechanic: { select: { authUserId: true } },
      repairTicket: {
        select: {
          id: true,
          repairNumber: true,
          repairStatus: true,
          vehicle: { select: { plateNumber: true } },
          issues: {
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: 1,
            select: { category: { select: { name: true } } },
          },
        },
      },
    },
  });

  const rows: Row[] = [];
  for (const a of assignments) {
    const ticket = a.repairTicket;
    // AC-2: nobody hears of their own action
    if (!a.assignedByUserId || a.assignedByUserId === a.mechanic.authUserId) continue;
    const fresh =
      !isFinished(ticket.repairStatus) &&
      now - a.assignedAt.getTime() < FRESH_DAYS * DAY;
    rows.push(
      item(
        'ticket.assigned',
        a.assignedAt,
        a.mechanic.authUserId,
        { userId: a.assignedByUserId, name: a.assignedByName ?? 'VRMS' },
        {
          repairNumber: ticket.repairNumber,
          plate: ticket.vehicle.plateNumber,
          issue: ticket.issues[0]?.category?.name ?? null,
        },
        ticket.id,
        readTime(a.assignedAt, now, fresh),
      ),
    );
  }

  await prisma.notification.deleteMany({});
  await prisma.notificationPreference.deleteMany({});
  for (let i = 0; i < rows.length; i += 500) {
    await prisma.notification.createMany({ data: rows.slice(i, i + 500) });
  }
  const markers = await stampAlertMarkers(prisma);
  console.log(
    `Notifications: ${rows.length} (${rows.filter((r) => !r.readAt).length} unread); alert markers stamped on ${markers} tickets`,
  );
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
