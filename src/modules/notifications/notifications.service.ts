import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import type { PermissionKey } from '../../auth/permissions/catalog';
import { PermissionsService } from '../../auth/permissions/permissions.service';
import type { Env } from '../../config/env';
import { SettingsService } from '../../settings/settings.service';
import { actorRoleName } from './actor-role-name';
import {
  clip,
  MESSAGE_MAX,
  NOTIFICATION_CATALOG,
  NOTIFICATION_TYPES,
  NotificationData,
  NotificationType,
  RecipientRule,
  TITLE_MAX,
} from './notification-catalog';
import {
  enqueueNotificationEmails,
  enqueueNotificationPushes,
} from '../integrations/deliveries/enqueue-delivery';
import { chunkNew, publish } from './notify-channel';
import { channelsFor } from './preferences';
import { takeQueued } from './notify-queue';
import { isFinished } from '../vrms/ticket-statuses';
import { referralLabel } from '../integrations/referrals/referral-intake';
import type { Actor } from '../vrms/audit-events';

type Tx = Prisma.TransactionClient;
type TicketStatus = Parameters<typeof isFinished>[0];

/**
 * Whose action caused the events. A person carries their welinc-auth id (from the token, never a
 * body); a job, VMMS or BMS has none, so nobody is skipped (AC-2).
 */
export type NotifyActor =
  | { userId: string; name: string }
  | { userId: null; name: 'VRMS' | 'VMMS' | 'BMS' };

export type NotifyEvent = {
  type: NotificationType;
  /** Every type except `referral.received`. */
  ticketId?: string;
  /** `referral.received`. */
  referralId?: string;
  /** The `changed` rule: the Mechanic ids added or removed. */
  mechanicIds?: string[];
  /** The change itself: old and new priority or date, remarks, reason, BMS job order. */
  data?: NotificationData;
  /**
   * Spec 0046, AC-20: the garage of an event with no ticket (a referral, retirement or register
   * request names its truck's garage). A ticket's own garage wins when both are set.
   */
  garageId?: string;
};

/**
 * The actor of a person's action: their token id and, as the name every notification shows, their
 * VRMS role (`actorRoleName`).
 */
export function personActor(user: Actor): NotifyActor {
  const roles = user.roles
    .filter((r) => r.system === user.system)
    .map((r) => r.role);
  return { userId: user.sub, name: actorRoleName(roles) };
}

type Recipient = { userId: string; viaAssigned: boolean };

type Planned = {
  event: NotifyEvent;
  recipient: Recipient;
  rank: number;
};

const TIMED = new Set<NotificationType>(['ticket.due_soon', 'ticket.overdue']);

/** Catalog: these only reach anyone while the ticket is open. */
const OPEN_ONLY = new Set<NotificationType>([
  ...TIMED,
  'ticket.priority_changed',
  'ticket.due_changed',
]);

const TYPE_RANK = new Map(NOTIFICATION_TYPES.map((t, i) => [t, i]));

type TicketSnapshot = {
  id: string;
  repairNumber: string;
  priority: string;
  dueAt: Date | null;
  repairStatus: TicketStatus;
  plate: string;
  issue: string | null;
  assigned: string[];
  /** Spec 0038: the latest shop job's sender and closer, while it is open or just closed. */
  outsourceSender: string | null;
  outsourceCloser: string | null;
  garageId: string;
};

/**
 * Spec 0031: VRMS's one notification service. `notify` runs inside the transaction of the change
 * that caused the events, so a rolled back change leaves no row and sends nothing (AC-1).
 */
@Injectable()
export class NotificationsService {
  constructor(
    private readonly permissions: PermissionsService,
    private readonly settings: SettingsService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** AC-26: a blank NOTIFY_SMTP_HOST turns notification email off for the whole server. */
  get emailAvailable(): boolean {
    return !!this.config.get('NOTIFY_SMTP_HOST', { infer: true });
  }

  /** Spec 0035, AC-23: a blank EXPO_ACCESS_TOKEN turns phone push off for the whole server. */
  get pushAvailable(): boolean {
    return !!this.config.get('EXPO_ACCESS_TOKEN', { infer: true });
  }

  /**
   * Takes every event of one action (its own, plus those applyStatusMove and setDueAt queued on
   * this transaction), resolves recipients in the transaction, skips the actor, keeps one item
   * per person (AC-31), applies the person's choices and writes the rows. Call it once, last,
   * in every transaction that changes a ticket, even with no events of its own. Returns the ids
   * written per person.
   */
  async notify(
    tx: Tx,
    actor: NotifyActor,
    own: NotifyEvent[] = [],
  ): Promise<Record<string, string[]>> {
    const events = [...takeQueued(tx), ...own];
    if (!events.length) return {};
    const tickets = await this.loadTickets(tx, events);
    const referrals = await this.loadReferrals(tx, events);
    const planned: Planned[] = [];
    for (const event of events) {
      const ticket = event.ticketId ? tickets.get(event.ticketId) : undefined;
      if (event.ticketId && !ticket) continue;
      if (
        ticket &&
        OPEN_ONLY.has(event.type) &&
        isFinished(ticket.repairStatus)
      ) {
        continue;
      }
      for (const recipient of await this.recipients(tx, event, ticket)) {
        if (actor.userId && recipient.userId === actor.userId) continue; // AC-2
        planned.push({
          event,
          recipient,
          rank: TYPE_RANK.get(event.type) ?? 99,
        });
      }
    }
    const chosen = mergePerPerson(planned);
    if (!chosen.length) return {};

    const prefs = await tx.notificationPreference.findMany({
      where: {
        authUserId: { in: [...new Set(chosen.map((p) => p.recipient.userId))] },
        type: { in: [...new Set(chosen.map((p) => p.event.type))] },
      },
    });
    const prefOf = (userId: string, type: string) =>
      prefs.find((p) => p.authUserId === userId && p.type === type);

    const ctx = {
      emailAvailable: this.emailAvailable,
      pushAvailable: this.pushAvailable,
      settings: this.settings,
    };
    const rows: Prisma.NotificationCreateManyInput[] = [];
    const emails: { recipientUserId: string; notificationId: string }[] = [];
    const pushes: { recipientUserId: string; notificationId: string }[] = [];
    for (const { event, recipient } of chosen) {
      const entry = NOTIFICATION_CATALOG[event.type];
      // AC-19: Bell off and Email or Push on keeps a row for those only; all off writes nothing
      const { inApp, email, push } = channelsFor(
        event.type,
        prefOf(recipient.userId, event.type),
        recipient.viaAssigned,
        ctx,
      );
      if (!inApp && !email && !push) continue;

      const ticket = event.ticketId ? tickets.get(event.ticketId) : undefined;
      const referral = event.referralId
        ? referrals.get(event.referralId)
        : undefined;
      const data = snapshot(event, ticket, referral);
      const text = entry.text(data, actor.name);
      const id = randomUUID();
      if (email)
        emails.push({ recipientUserId: recipient.userId, notificationId: id });
      if (push)
        pushes.push({ recipientUserId: recipient.userId, notificationId: id });
      rows.push({
        id,
        recipientUserId: recipient.userId,
        type: event.type,
        category: entry.category,
        severity: entry.severity(data),
        title: clip(text.title, TITLE_MAX),
        message: clip(text.message, MESSAGE_MAX),
        data,
        actorUserId: actor.userId,
        actorName: actor.name.slice(0, 100),
        targetType: entry.target,
        targetId:
          entry.target === 'KNOWLEDGE_ENTRY'
            ? ((data.entryId as string | undefined) ?? null)
            : entry.target === 'REPORT' ||
                entry.target === 'REPORT_SUBSCRIPTIONS'
              ? ((data.subscriptionId as string | undefined) ?? null)
              : entry.target === 'REFERRAL'
                ? (event.referralId ?? null)
                : (event.ticketId ?? null),
        repairTicketId: event.ticketId ?? null,
        inApp,
      });
    }
    if (!rows.length) return {};
    await tx.notification.createMany({ data: rows });
    // AC-22: the emails commit with the rows, due after the delay
    const delay = this.settings.get('notifications.email_delay_minutes');
    await enqueueNotificationEmails(
      tx,
      emails,
      new Date(Date.now() + delay * 60_000),
    );
    // Spec 0035, AC-19: one push per item, due at once, committed with the rows
    await enqueueNotificationPushes(tx, pushes);

    const byUser: Record<string, string[]> = {};
    for (const row of rows) {
      if (!row.inApp) continue;
      (byUser[row.recipientUserId] ??= []).push(row.id as string);
    }
    await publish(tx, chunkNew(byUser));
    return byUser;
  }

  /**
   * Spec 0038, 0004 AC-44: how many active people hold a key, leaving one person out (the closer,
   * who can't approve their own close).
   */
  async holderCount(
    db: Tx,
    key: PermissionKey,
    exceptUserId: string | null,
    garageId?: string,
  ): Promise<number> {
    const roles = this.permissions.rolesHolding(key);
    if (!roles.length) return 0;
    return db.vrmsPerson.count({
      where: {
        isActive: true,
        deleted: false,
        roles: { hasSome: roles },
        ...(exceptUserId ? { authUserId: { not: exceptUserId } } : {}),
        // Spec 0046, Coverage: only approvers who can act on this ticket's garage
        ...(garageId === undefined ? {} : this.inGarage(garageId)),
      },
    });
  }

  /**
   * Spec 0046, AC-20: who hears of an event in `garageId` (null: an event with no garage). Kept:
   * everyone not limited (holds garages.all through any role, or lacks ticket.view_all, as
   * GarageAccess decides), and limited people given that garage. Before garages.all has
   * synced nobody is limited (AC-26).
   */
  private inGarage(garageId: string | null): Prisma.VrmsPersonWhereInput {
    if (!this.permissions.hasSynced('garages.all')) return {};
    return {
      OR: [
        { roles: { hasSome: this.permissions.rolesHolding('garages.all') } },
        {
          NOT: {
            roles: {
              hasSome: this.permissions.rolesHolding('ticket.view_all'),
            },
          },
        },
        ...(garageId ? [{ personGarages: { some: { garageId } } }] : []),
      ],
    };
  }

  private async recipients(
    tx: Tx,
    event: NotifyEvent,
    ticket: TicketSnapshot | undefined,
  ): Promise<Recipient[]> {
    const found = new Map<string, Recipient>();
    const add = (userId: string, viaAssigned: boolean) => {
      const had = found.get(userId);
      found.set(userId, {
        userId,
        viaAssigned: viaAssigned || (had?.viaAssigned ?? false),
      });
    };
    for (const rule of NOTIFICATION_CATALOG[event.type].recipients) {
      for (const userId of await this.byRule(tx, rule, event, ticket)) {
        add(
          userId,
          rule.kind === 'assigned' ||
            rule.kind === 'changed' ||
            rule.kind === 'outsourceSender',
        );
      }
    }
    return [...found.values()];
  }

  private async byRule(
    tx: Tx,
    rule: RecipientRule,
    event: NotifyEvent,
    ticket: TicketSnapshot | undefined,
  ): Promise<string[]> {
    // Spec 0041: the caller has already checked the person's rights
    if (rule.kind === 'person') {
      const userId = event.data?.recipientUserId;
      return typeof userId === 'string' ? [userId] : [];
    }
    if (rule.kind === 'assigned') return ticket?.assigned ?? [];
    if (rule.kind === 'outsourceSender') {
      return ticket?.outsourceSender ? [ticket.outsourceSender] : [];
    }
    if (rule.kind === 'outsourceCloser') {
      return ticket?.outsourceCloser ? [ticket.outsourceCloser] : [];
    }
    if (rule.kind === 'changed') {
      if (!event.mechanicIds?.length) return [];
      const mechanics = await tx.mechanic.findMany({
        where: { id: { in: event.mechanicIds }, isActive: true },
        select: { authUserId: true },
      });
      return mechanics.map((m) => m.authUserId);
    }
    // AC-3: roles from the matrix, temporary roles included (roles holds them too)
    const roles = this.permissions.rolesHolding(rule.key);
    if (!roles.length) return [];
    const people = await tx.vrmsPerson.findMany({
      where: {
        isActive: true,
        deleted: false,
        roles: { hasSome: roles },
        // Spec 0046, AC-20: the ticket's garage, else the event's own (a truck's garage)
        ...this.inGarage(ticket?.garageId ?? event.garageId ?? null),
      },
      select: { authUserId: true },
    });
    return people.map((p) => p.authUserId);
  }

  private async loadTickets(tx: Tx, events: NotifyEvent[]) {
    const ids = [
      ...new Set(
        events.map((e) => e.ticketId).filter((id): id is string => !!id),
      ),
    ];
    const map = new Map<string, TicketSnapshot>();
    if (!ids.length) return map;
    const rows = await tx.repairTicket.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        repairNumber: true,
        priority: true,
        dueAt: true,
        repairStatus: true,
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
        // Spec 0038: a pulled back or cancelled job's people no longer hear of the ticket
        outsourcedJobs: {
          where: { state: { in: ['AT_SHOP', 'AWAITING_APPROVAL', 'CLOSED'] } },
          orderBy: { sequence: 'desc' },
          take: 1,
          select: { state: true, sentByUserId: true, closedByUserId: true },
        },
      },
    });
    for (const row of rows) {
      map.set(row.id, {
        id: row.id,
        repairNumber: row.repairNumber,
        priority: row.priority,
        dueAt: row.dueAt,
        repairStatus: row.repairStatus,
        plate: row.vehicle.plateNumber,
        issue: row.issues[0]?.category?.name ?? null,
        assigned: row.assignments.map((a) => a.mechanic.authUserId),
        outsourceSender: liveJob(row)?.sentByUserId ?? null,
        outsourceCloser: liveJob(row)?.closedByUserId ?? null,
        garageId: row.garageId,
      });
    }
    return map;
  }

  private async loadReferrals(tx: Tx, events: NotifyEvent[]) {
    const ids = [
      ...new Set(
        events.map((e) => e.referralId).filter((id): id is string => !!id),
      ),
    ];
    const map = new Map<string, NotificationData>();
    if (!ids.length) return map;
    const rows = await tx.referral.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        vehiclePlate: true,
        workOrderNumber: true,
        findings: true,
      },
    });
    for (const row of rows) {
      map.set(row.id, {
        plate: row.vehiclePlate,
        // Child 0005, AC-30: a fuel anomaly referral may have no work order
        woNumber: referralLabel(row),
        findingsCount: Array.isArray(row.findings) ? row.findings.length : 0,
      });
    }
    return map;
  }
}

/**
 * AC-31: one item per person per action. A priority change and a due date change in one action
 * become one `ticket.priority_changed` that also names the date; otherwise the type first in the
 * catalog wins (an assignment beats a due date change on the same edit).
 */
export function mergePerPerson(planned: Planned[]): Planned[] {
  const byUser = new Map<string, Planned[]>();
  for (const p of planned) {
    const list = byUser.get(p.recipient.userId) ?? [];
    list.push(p);
    byUser.set(p.recipient.userId, list);
  }
  const out: Planned[] = [];
  for (const list of byUser.values()) {
    list.sort((a, b) => a.rank - b.rank);
    const first = list[0];
    const due = list.find((p) => p.event.type === 'ticket.due_changed');
    if (first.event.type === 'ticket.priority_changed' && due) {
      out.push({
        ...first,
        event: {
          ...first.event,
          data: { ...first.event.data, dueAt: due.event.data?.dueAt ?? null },
        },
        recipient: {
          userId: first.recipient.userId,
          viaAssigned: list.some((p) => p.recipient.viaAssigned),
        },
      });
      continue;
    }
    out.push({
      ...first,
      recipient: {
        userId: first.recipient.userId,
        viaAssigned: list.some((p) => p.recipient.viaAssigned),
      },
    });
  }
  return out;
}

/** The `data` snapshot: the ticket or referral values, then the change's own values on top. */
/**
 * Spec 0038: the ticket's latest shop job while it still speaks for the ticket: open, or closed
 * with the ticket (just decided). A closed job on a ticket reopened for in house work doesn't.
 */
export function liveJob(row: {
  repairStatus: TicketStatus;
  outsourcedJobs: {
    state: string;
    sentByUserId: string;
    closedByUserId: string | null;
  }[];
}) {
  const job = row.outsourcedJobs[0];
  if (!job) return null;
  if (job.state === 'CLOSED' && row.repairStatus !== 'CLOSED') return null;
  return job;
}

function snapshot(
  event: NotifyEvent,
  ticket: TicketSnapshot | undefined,
  referral: NotificationData | undefined,
): NotificationData {
  const base: NotificationData = ticket
    ? {
        repairNumber: ticket.repairNumber,
        plate: ticket.plate,
        issue: ticket.issue,
        priority: ticket.priority,
        // Only the timed alerts read the ticket's own date; a change passes its dates itself,
        // and a priority change names a date only when merged with one (AC-31)
        ...(TIMED.has(event.type)
          ? { dueAt: ticket.dueAt?.toISOString() ?? null }
          : {}),
      }
    : { ...referral };
  const extra = { ...event.data };
  for (const key of ['remarks', 'reason'] as const) {
    if (typeof extra[key] === 'string') extra[key] = clip(extra[key]);
  }
  return { ...base, ...extra };
}
