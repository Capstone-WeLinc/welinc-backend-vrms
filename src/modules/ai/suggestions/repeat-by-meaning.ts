import { Injectable } from '@nestjs/common';
import { SettingsService } from '../../../settings/settings.service';
import { PrismaService } from '../../../shared/prisma.service';
import { AiGateway } from '../ai-gateway.service';

type Row = { id: string; score: number };

/**
 * Spec 0042, AC-17: the repeat link by meaning, a step of the SUGGEST job (it also runs for a
 * Closed ticket). Candidates are spec 0044's: same truck, on another ticket that closed within
 * `tickets.repeat_repair_days` before the issue was created. The closest at or above
 * `ai.repeat_match` replaces the link and stores its score; with none, a word link made by
 * "same category, similar words" is cleared and one made by the same linked known fix stays.
 */
@Injectable()
export class RepeatByMeaning {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly ai: AiGateway,
  ) {}

  /** Runs for every issue of the ticket that has a current embedding; a no-op when AI is unusable. */
  async run(ticketId: string): Promise<void> {
    if (!this.ai.enabled || (await this.ai.pausedUntil())) return;
    const model = this.ai.embedModel;
    const floor = this.settings.get('ai.repeat_match') / 100;
    const days = this.settings.get('tickets.repeat_repair_days');
    const issues = await this.prisma.repairIssue.findMany({
      where: { repairTicketId: ticketId },
      select: {
        id: true,
        createdAt: true,
        knowledgeEntryId: true,
        repeatOfIssueId: true,
        repeatMatch: true,
        repairTicket: { select: { vehicleId: true } },
      },
    });
    for (const issue of issues) {
      // No current embedding yet: leave the link to the word matcher
      const [{ n }] = await this.prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM issue_embeddings
        WHERE issue_id = ${issue.id}::uuid AND model = ${model}`;
      if (!n) continue;
      const rows = await this.prisma.$queryRaw<Row[]>`
        SELECT c.id::text AS id, (1 - (ce.embedding <=> q.embedding))::float8 AS score
        FROM issue_embeddings q
        JOIN repair_issues c ON c.id <> q.issue_id
        JOIN repair_tickets t ON t.id = c.repair_ticket_id
        JOIN issue_embeddings ce ON ce.issue_id = c.id AND ce.model = q.model
        WHERE q.issue_id = ${issue.id}::uuid AND q.model = ${model}
          AND t.vehicle_id = ${issue.repairTicket.vehicleId}::uuid
          AND t.repair_status = 'CLOSED'
          AND t.id <> ${ticketId}::uuid
          AND t.closed_at IS NOT NULL
          AND t.closed_at <= ${issue.createdAt}
          AND t.closed_at >= ${issue.createdAt}::timestamptz - make_interval(days => ${days})
          AND 1 - (ce.embedding <=> q.embedding) >= ${floor}
        ORDER BY score DESC, t.closed_at DESC
        LIMIT 1`;
      const best = rows[0];
      if (best) {
        if (
          best.id !== issue.repeatOfIssueId ||
          issue.repeatMatch !== best.score
        )
          await this.prisma.repairIssue.update({
            where: { id: issue.id },
            data: { repeatOfIssueId: best.id, repeatMatch: best.score },
          });
        continue;
      }
      if (!issue.repeatOfIssueId) continue;
      // No close meaning: keep a link made by the same linked known fix, clear the rest. A link
      // set by meaning that no longer reaches the floor is cleared too.
      const keep =
        issue.repeatMatch == null &&
        issue.knowledgeEntryId != null &&
        (await this.prisma.repairIssue.count({
          where: {
            id: issue.repeatOfIssueId,
            knowledgeEntryId: issue.knowledgeEntryId,
          },
        })) > 0;
      if (!keep)
        await this.prisma.repairIssue.update({
          where: { id: issue.id },
          data: { repeatOfIssueId: null, repeatMatch: null },
        });
    }
  }
}
