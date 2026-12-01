import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  canViewCosts,
  type AppAbility,
} from '../../auth/permissions/ability.factory';
import { PrismaService } from '../../shared/prisma.service';
import { hiddenAuditEvents } from './audit-events';
import { readableTickets } from './ticket-access';

/** Spec 0037, AC-14: an `upTo` further ahead of the server's clock than this answers 400. */
export const SEEN_FUTURE_MARGIN_MS = 5_000;

/**
 * Spec 0037, AC-14: what the stored time becomes. Within the margin a later time is stored as now;
 * further ahead is a bad request. Pure, so the rule is tested without a database.
 */
export function clampSeenAt(upTo: Date, now: Date): Date {
  const ahead = upTo.getTime() - now.getTime();
  if (ahead > SEEN_FUTURE_MARGIN_MS) {
    throw new BadRequestException({
      statusCode: 400,
      code: 'VALIDATION_FAILED',
      message: 'That time is in the future.',
    });
  }
  return ahead > 0 ? now : upTo;
}

/**
 * Spec 0037, AC-14 and AC-15: when a person last looked at a ticket, and which tickets changed
 * since. `last_seen_at` only moves forward, so two tabs racing can only advance it.
 */
@Injectable()
export class TicketViewsService {
  constructor(private readonly prisma: PrismaService) {}

  /** AC-14, AC-18: 404 for a ticket the caller may not read, so the route can't probe for tickets. */
  async markSeen(
    ticketId: string,
    userId: string,
    upTo: Date,
    ability: AppAbility,
    now = new Date(),
  ): Promise<void> {
    const seenAt = clampSeenAt(upTo, now);
    const scope = readableTickets(ability);
    const readable = scope
      ? await this.prisma.repairTicket.count({
          where: { AND: [{ id: ticketId }, scope] },
        })
      : 0;
    if (!readable) throw new NotFoundException('Repair ticket not found');
    await this.prisma.$executeRaw`
      INSERT INTO ticket_views (user_id, repair_ticket_id, last_seen_at, updated_at)
      VALUES (${userId}::uuid, ${ticketId}::uuid, ${seenAt}, ${now})
      ON CONFLICT (user_id, repair_ticket_id) DO UPDATE
        SET last_seen_at = GREATEST(ticket_views.last_seen_at, EXCLUDED.last_seen_at),
            updated_at = EXCLUDED.updated_at
    `;
  }

  /**
   * AC-15: the ids among `ticketIds` that changed since this person last opened them: a views row
   * exists, and an audit row the person may see, made by someone else (system rows count), is
   * newer. A ticket never opened shows nothing. Two queries for the whole page.
   */
  async changedSince(
    userId: string,
    ticketIds: string[],
    ability: AppAbility,
  ): Promise<Set<string>> {
    if (!userId || !ticketIds.length) return new Set();
    const views = await this.prisma.ticketView.findMany({
      where: { userId, repairTicketId: { in: ticketIds } },
      select: { repairTicketId: true, lastSeenAt: true },
    });
    if (!views.length) return new Set();
    const seenAt = new Map(views.map((v) => [v.repairTicketId, v.lastSeenAt]));
    const oldest = views.reduce(
      (min, v) => (v.lastSeenAt < min ? v.lastSeenAt : min),
      views[0].lastSeenAt,
    );
    const filters: Prisma.AuditLogWhereInput[] = [
      { repairTicketId: { in: [...seenAt.keys()] } },
      { createdAt: { gt: oldest } },
      { OR: [{ actorUserId: null }, { actorUserId: { not: userId } }] },
    ];
    const hidden = hiddenAuditEvents(canViewCosts(ability));
    if (hidden) filters.push(hidden);
    const newest = await this.prisma.auditLog.groupBy({
      by: ['repairTicketId'],
      where: { AND: filters },
      _max: { createdAt: true },
    });
    const changed = new Set<string>();
    for (const row of newest) {
      const id = row.repairTicketId;
      const at = row._max.createdAt;
      const seen = id ? seenAt.get(id) : undefined;
      if (id && at && seen && at > seen) changed.add(id);
    }
    return changed;
  }
}
