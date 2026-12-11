import { Injectable, Optional } from '@nestjs/common';
import { KnowledgeReviewService } from '../knowledge/knowledge-review.service';
import { SuggestionStatus } from '@prisma/client';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { PrismaService } from '../../shared/prisma.service';
import { pickedTicketWhere, readableTickets } from './ticket-access';
import {
  followsPicker,
  isInRoster,
  viewAllowed,
  viewWhere,
  type RepairView,
  type ViewCaller,
} from './repair-views';

/** `GET /vrms/nav/counts` (spec 0027, AC-5): only the counts of sub pages the caller can see. */
export type NavCounts = Partial<
  Record<
    Exclude<RepairView, 'done'> | 'suggestions' | 'knowledgeReview',
    number
  >
>;

/**
 * Which counts the caller's sidebar shows: the ticket_view_all sub pages, or the caller's own
 * three (Done has no count), mirroring web-vrms's `getNavSections`.
 */
function countedViews(caller: ViewCaller): Exclude<RepairView, 'done'>[] {
  if (caller.ability.can('ticket.view_all', 'Permission')) {
    // Spec 0049, AC-20: On hold sits under Waiting for sign off
    return caller.inRoster
      ? ['open', 'signoff', 'onhold', 'mine']
      : ['open', 'signoff', 'onhold'];
  }
  return caller.ability.can('ticket.view', 'Permission')
    ? ['active', 'sentBack']
    : [];
}

@Injectable()
export class NavCountsService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly review?: KnowledgeReviewService,
  ) {}

  /**
   * Each ticket count is `count(where)` with the very where `GET /vrms/repairs?view=` uses
   * (`readableTickets` around `viewWhere`), so it always equals that list's total. They run in
   * one transaction, plus one count for suggestions. A user with no VRMS keys gets `{}`.
   * `garageId` is the top bar's picker (spec 0046, AC-13): All open and Waiting for sign off
   * follow it, the counts of the caller's own work don't.
   */
  async counts(
    sub: string,
    ability: AppAbility,
    garageId?: string,
  ): Promise<NavCounts> {
    const caller: ViewCaller = {
      sub,
      ability,
      inRoster: await isInRoster(this.prisma, sub),
    };
    const scope = readableTickets(ability);
    const views = scope
      ? countedViews(caller).filter((view) => viewAllowed(view, caller))
      : [];
    const suggestions = ability.can('knowledge.edit', 'Permission');

    const results = await this.prisma.$transaction([
      ...views.map((view) =>
        this.prisma.repairTicket.count({
          where: {
            AND: [
              scope!,
              viewWhere(view, sub),
              ...(garageId && followsPicker(view)
                ? [pickedTicketWhere(ability, garageId)]
                : []),
            ],
          },
        }),
      ),
      ...(suggestions
        ? [
            this.prisma.knowledgeSuggestion.count({
              where: { status: SuggestionStatus.OPEN },
            }),
          ]
        : []),
    ]);

    const counts: NavCounts = {};
    views.forEach((view, index) => {
      counts[view] = results[index];
    });
    if (suggestions) counts.suggestions = results[views.length];
    // Spec 0044 AC-30: the To review count; `suggestions` stays until web-vrms moves over
    if (suggestions && this.review) {
      counts.knowledgeReview = (await this.review.count()).count;
    }
    return counts;
  }
}
