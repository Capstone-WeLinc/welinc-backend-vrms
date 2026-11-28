import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Notification, Prisma } from '@prisma/client';
import { PrismaService } from '../../shared/prisma.service';
import { ChannelMessage, publish } from './notify-channel';

// Spec 0031, API surface: the person's own inbox. Every read and change is scoped to the token's
// user, and reads only bell rows (`inApp`); a row kept only for email never shows (AC-19, AC-21).

export type InboxFilter = 'unread' | 'all';

/** AC-27: VMMS's inbox item shape, plus the additive VRMS fields. */
export type InboxItem = {
  id: string;
  source: 'vrms';
  type: string;
  category: string;
  title: string;
  message: string;
  severity: string;
  isRead: boolean;
  readAt: string | null;
  createdAt: string;
  actorName: string | null;
  repairTicketId: string | null;
  actionTarget: { type: string; id: string } | null;
  data: Prisma.JsonValue;
};

export type InboxCounts = {
  total: number;
  unread: number;
  unreadGroups: number;
};

export type InboxGroup = {
  key: string;
  ticket: { id: string; repairNumber: string; plate: string } | null;
  latest: InboxItem;
  items: InboxItem[];
  itemCount: number;
  unreadCount: number;
};

/** Items shown inside a group before its own Show more. */
export const GROUP_ITEMS = 5;

export const NOT_FOUND = {
  statusCode: 404,
  code: 'NOTIFICATION_NOT_FOUND',
  message: 'Notification not found.',
};

const INVALID_CURSOR = {
  statusCode: 400,
  code: 'INVALID_CURSOR',
  message: 'The cursor is not valid. Load the first page again.',
};

/** An opaque keyset cursor: the last row's time and id (or group key). */
export function encodeCursor(at: Date, id: string): string {
  return Buffer.from(JSON.stringify([at.toISOString(), id])).toString(
    'base64url',
  );
}

export function decodeCursor(cursor: string): { at: Date; id: string } {
  try {
    const value: unknown = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    );
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      typeof value[1] === 'string' &&
      /^[0-9a-f-]{36}$/i.test(value[1])
    ) {
      const at = new Date(value[0]);
      if (!Number.isNaN(at.getTime())) return { at, id: value[1] };
    }
  } catch {
    // falls through to the 400
  }
  throw new BadRequestException(INVALID_CURSOR);
}

export function toItem(row: Notification): InboxItem {
  return {
    id: row.id,
    source: 'vrms',
    type: row.type,
    category: row.category,
    title: row.title,
    message: row.message,
    severity: row.severity,
    isRead: row.readAt !== null,
    readAt: row.readAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    actorName: row.actorName,
    repairTicketId: row.repairTicketId,
    actionTarget:
      row.targetType && row.targetId
        ? { type: row.targetType, id: row.targetId }
        : null,
    data: row.data,
  };
}

/** A snapshot value as text; anything but a string or number is empty. */
function text(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value)
    : '';
}

const ORDER: Prisma.NotificationOrderByWithRelationInput[] = [
  { createdAt: 'desc' },
  { id: 'desc' },
];

@Injectable()
export class InboxService {
  constructor(private readonly prisma: PrismaService) {}

  /** The flat view (AC-27), or one group's items with `ticketId`. */
  async flat(
    userId: string,
    opts: {
      filter: InboxFilter;
      limit: number;
      cursor?: string;
      ticketId?: string;
    },
  ) {
    const after = opts.cursor ? decodeCursor(opts.cursor) : null;
    const where: Prisma.NotificationWhereInput = {
      recipientUserId: userId,
      inApp: true,
      ...(opts.filter === 'unread' ? { readAt: null } : {}),
      ...(opts.ticketId ? { repairTicketId: opts.ticketId } : {}),
      ...(after
        ? {
            OR: [
              { createdAt: { lt: after.at } },
              { createdAt: after.at, id: { lt: after.id } },
            ],
          }
        : {}),
    };
    const [rows, counts] = await Promise.all([
      this.prisma.notification.findMany({
        where,
        orderBy: ORDER,
        take: opts.limit + 1,
      }),
      this.counts(userId),
    ]);
    const page = rows.slice(0, opts.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toItem),
      nextCursor:
        rows.length > opts.limit && last
          ? encodeCursor(last.createdAt, last.id)
          : null,
      counts: { total: counts.total, unread: counts.unread },
    };
  }

  /**
   * AC-7: groups by ticket (an item with no ticket is its own group), newest group first, grouped
   * in SQL so Show more never splits one. Under `unread` a group holds and counts unread only.
   */
  async grouped(
    userId: string,
    opts: { filter: InboxFilter; limit: number; cursor?: string },
  ) {
    const after = opts.cursor ? decodeCursor(opts.cursor) : null;
    const unreadOnly =
      opts.filter === 'unread' ? Prisma.sql`AND read_at IS NULL` : Prisma.empty;
    const afterSql = after
      ? Prisma.sql`WHERE (latest_at, key) < (${after.at}::timestamptz, ${after.id}::uuid)`
      : Prisma.empty;
    const groups = await this.prisma.$queryRaw<
      {
        key: string;
        latest_at: Date;
        item_count: number;
        unread_count: number;
      }[]
    >`
      SELECT key, latest_at, item_count, unread_count FROM (
        SELECT COALESCE(repair_ticket_id, id) AS key,
               MAX(created_at) AS latest_at,
               COUNT(*)::int AS item_count,
               (COUNT(*) FILTER (WHERE read_at IS NULL))::int AS unread_count
        FROM notifications
        WHERE recipient_user_id = ${userId}::uuid AND in_app ${unreadOnly}
        GROUP BY 1
      ) g
      ${afterSql}
      ORDER BY latest_at DESC, key DESC
      LIMIT ${opts.limit + 1}
    `;
    const page = groups.slice(0, opts.limit);
    const keys = page.map((g) => g.key);
    const picked = keys.length
      ? await this.prisma.$queryRaw<{ id: string }[]>`
          SELECT id FROM (
            SELECT id, ROW_NUMBER() OVER (
              PARTITION BY COALESCE(repair_ticket_id, id) ORDER BY created_at DESC, id DESC
            ) AS rn
            FROM notifications
            WHERE recipient_user_id = ${userId}::uuid AND in_app ${unreadOnly}
              AND COALESCE(repair_ticket_id, id) = ANY(${keys}::uuid[])
          ) x
          WHERE rn <= ${GROUP_ITEMS}
        `
      : [];
    const [rows, counts] = await Promise.all([
      picked.length
        ? this.prisma.notification.findMany({
            where: { id: { in: picked.map((p) => p.id) } },
            orderBy: ORDER,
          })
        : Promise.resolve([] as Notification[]),
      this.counts(userId),
    ]);
    const byKey = new Map<string, Notification[]>();
    for (const row of rows) {
      const key = row.repairTicketId ?? row.id;
      byKey.set(key, [...(byKey.get(key) ?? []), row]);
    }
    const out: InboxGroup[] = [];
    for (const g of page) {
      const items = byKey.get(g.key) ?? [];
      const latest = items[0];
      if (!latest) continue;
      const snap = (latest.data ?? {}) as Record<string, unknown>;
      out.push({
        key: g.key,
        ticket: latest.repairTicketId
          ? {
              id: latest.repairTicketId,
              repairNumber: text(snap.repairNumber),
              plate: text(snap.plate),
            }
          : null,
        latest: toItem(latest),
        items: items.map(toItem),
        itemCount: g.item_count,
        unreadCount: g.unread_count,
      });
    }
    const last = page[page.length - 1];
    return {
      groups: out,
      nextCursor:
        groups.length > opts.limit && last
          ? encodeCursor(last.latest_at, last.key)
          : null,
      counts,
    };
  }

  /** Every bell row, the unread ones, and the tickets (groups) with unread items (AC-5). */
  async counts(userId: string): Promise<InboxCounts> {
    const [row] = await this.prisma.$queryRaw<
      { total: number; unread: number; unread_groups: number }[]
    >`
      SELECT COUNT(*)::int AS total,
             (COUNT(*) FILTER (WHERE read_at IS NULL))::int AS unread,
             (COUNT(DISTINCT COALESCE(repair_ticket_id, id)) FILTER (WHERE read_at IS NULL))::int AS unread_groups
      FROM notifications
      WHERE recipient_user_id = ${userId}::uuid AND in_app
    `;
    return {
      total: row?.total ?? 0,
      unread: row?.unread ?? 0,
      unreadGroups: row?.unread_groups ?? 0,
    };
  }

  /** AC-9: idempotent; another person's id, or an email only row, answers 404 (AC-21). */
  async markRead(userId: string, id: string) {
    await this.ownOrThrow(userId, id);
    const { count } = await this.prisma.notification.updateMany({
      where: { id, recipientUserId: userId, readAt: null },
      data: { readAt: new Date() },
    });
    return this.changed(userId, count, { k: 'read', u: userId, ids: [id] });
  }

  async markUnread(userId: string, id: string) {
    await this.ownOrThrow(userId, id);
    const { count } = await this.prisma.notification.updateMany({
      where: { id, recipientUserId: userId, readAt: { not: null } },
      data: { readAt: null },
    });
    return this.changed(userId, count, { k: 'unread', u: userId, id });
  }

  /** AC-8: opening a group marks every unread item of it read; no items is a no op. */
  async markTicketRead(userId: string, ticketId: string) {
    const { count } = await this.prisma.notification.updateMany({
      where: {
        repairTicketId: ticketId,
        recipientUserId: userId,
        inApp: true,
        readAt: null,
      },
      data: { readAt: new Date() },
    });
    return this.changed(userId, count, { k: 'read', u: userId, ticketId });
  }

  async markAllRead(userId: string) {
    const { count } = await this.prisma.notification.updateMany({
      where: { recipientUserId: userId, inApp: true, readAt: null },
      data: { readAt: new Date() },
    });
    return this.changed(userId, count, { k: 'read', u: userId, all: true });
  }

  private async ownOrThrow(userId: string, id: string) {
    const row = await this.prisma.notification.findFirst({
      where: { id, recipientUserId: userId, inApp: true },
      select: { id: true },
    });
    if (!row) throw new NotFoundException(NOT_FOUND);
  }

  /** Tells the person's other tabs (any replica) when something really changed (AC-9). */
  private async changed(
    userId: string,
    count: number,
    message: ChannelMessage,
  ) {
    if (count > 0) await publish(this.prisma, [message]);
    return { counts: await this.counts(userId) };
  }
}
