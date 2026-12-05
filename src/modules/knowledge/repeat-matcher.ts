import { Prisma } from '@prisma/client';
import { KNOWLEDGE_TUNING } from './knowledge.tuning';

// Spec 0044 AC-49: the word repeat matcher. An issue repeats an earlier one when it is on the
// same truck, on another ticket that CLOSED within the window before this issue was created, and
// either links the same known fix or sits in the same category with a similar description.

export type RepeatTrigger = 'create' | 'description' | 'link';

type Candidate = { id: string; sameFix: boolean; sim: number };

/** The best candidate: same fix first, then the most recently closed ticket, then similarity. */
export function pickRepeat(
  rows: Array<Candidate & { closedAt: Date }>,
): string | null {
  const minSim = KNOWLEDGE_TUNING.GROUP_SIMILARITY;
  const ok = rows.filter((r) => r.sameFix || r.sim >= minSim);
  if (ok.length === 0) return null;
  const ranked = [...ok].sort((a, b) => {
    if (a.sameFix !== b.sameFix) return a.sameFix ? -1 : 1;
    const t = b.closedAt.getTime() - a.closedAt.getTime();
    return t !== 0 ? t : b.sim - a.sim;
  });
  return ranked[0].id;
}

/**
 * Sets or clears one issue's word repeat link. A link set by meaning (repeat_match not null)
 * survives a description edit; a link change replaces it.
 */
export async function matchRepeat(
  tx: Prisma.TransactionClient,
  issueId: string,
  windowDays: number,
  trigger: RepeatTrigger,
): Promise<string | null> {
  const issue = await tx.repairIssue.findUnique({
    where: { id: issueId },
    select: {
      id: true,
      description: true,
      categoryId: true,
      knowledgeEntryId: true,
      repeatMatch: true,
      repeatOfIssueId: true,
      createdAt: true,
      repairTicketId: true,
      repairTicket: { select: { vehicleId: true } },
    },
  });
  if (!issue) return null;
  if (trigger === 'description' && issue.repeatMatch != null) {
    return issue.repeatOfIssueId;
  }

  const rows = await tx.$queryRaw<
    Array<{ id: string; same_fix: boolean; sim: number; closed_at: Date }>
  >(Prisma.sql`
    SELECT c.id,
           (${issue.knowledgeEntryId}::uuid IS NOT NULL
            AND c.knowledge_entry_id = ${issue.knowledgeEntryId}::uuid) AS same_fix,
           CASE WHEN ${issue.categoryId}::uuid IS NOT NULL AND c.category_id = ${issue.categoryId}::uuid
                THEN similarity(c.description, ${issue.description})::float8 ELSE 0 END AS sim,
           t.closed_at
      FROM repair_issues c
      JOIN repair_tickets t ON t.id = c.repair_ticket_id
     WHERE t.vehicle_id = ${issue.repairTicket.vehicleId}::uuid
       AND t.repair_status = 'CLOSED'
       AND t.id <> ${issue.repairTicketId}::uuid
       AND t.closed_at IS NOT NULL
       AND t.closed_at <= ${issue.createdAt}
       AND t.closed_at >= ${issue.createdAt}::timestamptz - make_interval(days => ${windowDays})
       AND c.id <> ${issue.id}::uuid`);

  const target = pickRepeat(
    rows.map((r) => ({
      id: r.id,
      sameFix: r.same_fix,
      sim: Number(r.sim),
      closedAt: new Date(r.closed_at),
    })),
  );
  if (target !== issue.repeatOfIssueId || issue.repeatMatch != null) {
    await tx.repairIssue.update({
      where: { id: issueId },
      data: { repeatOfIssueId: target, repeatMatch: null },
    });
  }
  return target;
}

/** On ticket create: every issue of the new ticket, in the order they were saved. */
export async function matchTicketRepeats(
  tx: Prisma.TransactionClient,
  ticketId: string,
  windowDays: number,
) {
  const issues = await tx.repairIssue.findMany({
    where: { repairTicketId: ticketId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true },
  });
  for (const i of issues) await matchRepeat(tx, i.id, windowDays, 'create');
}
