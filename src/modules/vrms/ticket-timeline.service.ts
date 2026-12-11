import { Injectable, NotFoundException } from '@nestjs/common';
import {
  type AppAbility,
  canViewCosts,
} from '../../auth/permissions/ability.factory';
import { PrismaService } from '../../shared/prisma.service';
import { auditCatalog, type AuditEvent } from './audit-events';
import { TimelineQueryDto } from './dto/timeline-query.dto';
import { RepairsService } from './repairs.service';
import { readableTickets } from './ticket-access';

/** Spec 0036, AC-3: the file an attachment event names, as it stands now. */
export type TimelineFile = {
  id: string;
  kind: string;
  fileName: string;
  /** Deleted since the event, or gone from the table. */
  removed: boolean;
};

export type TimelineEvent = AuditEvent & {
  file?: TimelineFile;
  /** The actor deleted their own account since (welinc-auth): the web shows "Deleted account". */
  actorDeleted?: true;
};

export type TicketTimeline = {
  data: TimelineEvent[];
  nextCursor: string | null;
  /** Spec 0037's per person seen time, read before this visit's seen call; null on a first visit. */
  lastSeenAt: string | null;
  isRepeatRepair: boolean;
};

const ATTACHMENT_EVENTS = new Set([
  'ATTACHMENT_ADDED',
  'ATTACHMENT_REMOVED',
  'ATTACHMENT_MOVED',
]);

/** The after value of one field in an event's changes. */
function changeAfter(event: AuditEvent, field: string): string | null {
  return event.changes.find((c) => c.field === field)?.after ?? null;
}

/** "Before photo: brake.jpg" back to the file name, for a row that is gone. */
function nameFromLabel(event: AuditEvent): string {
  const change = event.changes.find((c) => c.field === 'attachment');
  const text = change?.after ?? change?.before ?? '';
  const colon = text.indexOf(': ');
  return colon >= 0 ? text.slice(colon + 2) : text;
}

/**
 * Spec 0036, AC-1 to AC-6: one ticket's timeline for anyone who may read the ticket. The rows,
 * paging and hidden cost and document events come from the Audit logs reader, so the timeline
 * never shows what the caller couldn't see there (key invariant).
 */
@Injectable()
export class TicketTimelineService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repairs: RepairsService,
  ) {}

  /**
   * AC-4: the seven categories, COSTS left out without ticket.costs.view. Spec 0041's REPORTS
   * rows are about no ticket, so a ticket's timeline never offers that category.
   */
  catalog(ability: AppAbility) {
    return auditCatalog(canViewCosts(ability)).filter(
      (c) => c.category !== 'REPORTS',
    );
  }

  async timeline(
    ticketId: string,
    query: TimelineQueryDto,
    ability: AppAbility,
    userId: string,
  ): Promise<TicketTimeline> {
    // findAuditEvents has no ticket scope of its own, so check read access first (spec 0011)
    const scope = readableTickets(ability);
    const ticket = scope
      ? await this.prisma.repairTicket.findFirst({
          where: { AND: [scope, { id: ticketId }] },
          select: { isRepeatRepair: true },
        })
      : null;
    if (!ticket) throw new NotFoundException('Repair ticket not found');

    const [page, view] = await Promise.all([
      this.repairs.findAuditEvents(
        {
          ticketId,
          categories: query.categories,
          cursor: query.cursor,
          limit: query.limit,
        },
        ability,
      ),
      // AC-5: the divider's position; the web keeps the value its first load returned
      this.prisma.ticketView.findUnique({
        where: { userId_repairTicketId: { userId, repairTicketId: ticketId } },
        select: { lastSeenAt: true },
      }),
    ]);

    return {
      data: await this.withDeletedActors(await this.withFiles(page.data)),
      nextCursor: page.nextCursor,
      lastSeenAt: view?.lastSeenAt.toISOString() ?? null,
      isRepeatRepair: ticket.isRepeatRepair,
    };
  }

  /** Marks events whose actor has deleted their account (the directory copy says so). */
  private async withDeletedActors(
    events: TimelineEvent[],
  ): Promise<TimelineEvent[]> {
    const ids = [
      ...new Set(events.flatMap((e) => (e.actor?.id ? [e.actor.id] : []))),
    ];
    if (ids.length === 0) return events;
    const rows = await this.prisma.vrmsPerson.findMany({
      where: { authUserId: { in: ids }, deleted: true },
      select: { authUserId: true },
    });
    if (rows.length === 0) return events;
    const deleted = new Set(rows.map((r) => r.authUserId));
    return events.map((e) =>
      e.actor?.id && deleted.has(e.actor.id)
        ? { ...e, actorDeleted: true as const }
        : e,
    );
  }

  /** AC-3: each attachment event gains the file it names, read in one query. */
  private async withFiles(events: AuditEvent[]): Promise<TimelineEvent[]> {
    const ids = [
      ...new Set(
        events.flatMap((e) => {
          const id = ATTACHMENT_EVENTS.has(e.type)
            ? changeAfter(e, 'attachmentId')
            : null;
          return id ? [id] : [];
        }),
      ),
    ];
    if (ids.length === 0) return events;

    const rows = await this.prisma.attachment.findMany({
      where: { id: { in: ids } },
      select: { id: true, kind: true, fileName: true, deletedAt: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));

    return events.map((event) => {
      const id = ATTACHMENT_EVENTS.has(event.type)
        ? changeAfter(event, 'attachmentId')
        : null;
      if (!id) return event;
      const row = byId.get(id);
      const file: TimelineFile = row
        ? {
            id,
            kind: row.kind,
            fileName: row.fileName,
            removed: row.deletedAt !== null,
          }
        : {
            id,
            kind: changeAfter(event, 'kind') ?? '',
            fileName: nameFromLabel(event),
            removed: true,
          };
      return { ...event, file };
    });
  }
}
