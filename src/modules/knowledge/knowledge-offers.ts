import {
  OfferOutcome,
  OfferSource,
  OfferSurface,
  Prisma,
} from '@prisma/client';

// Spec 0044 AC-38: offer rows, one per (issue, fix). Every transition sets resolvedAt.

export type OfferInput = {
  entryId: string;
  rank: number;
  source: OfferSource;
  surface: OfferSurface;
};

/**
 * "Shown": a new row is PENDING; a second showing keeps the best (lowest) rank and the first
 * source and surface, and never changes the outcome. Only live fixes get a row.
 */
export async function recordOffers(
  tx: Prisma.TransactionClient,
  issueId: string,
  offers: OfferInput[],
  shownById: string | null,
) {
  const seen = new Map<string, OfferInput>();
  for (const o of offers) {
    const prev = seen.get(o.entryId);
    if (!prev || o.rank < prev.rank) seen.set(o.entryId, o);
  }
  if (seen.size === 0) return;
  const entries = await tx.knowledgeEntry.findMany({
    where: { id: { in: [...seen.keys()] }, status: 'ACTIVE' },
    select: { id: true, version: true },
  });
  for (const entry of entries) {
    const o = seen.get(entry.id)!;
    const existing = await tx.knowledgeOffer.findUnique({
      where: {
        repairIssueId_entryId: { repairIssueId: issueId, entryId: entry.id },
      },
      select: { id: true, rank: true },
    });
    if (!existing) {
      // Two posts at once for the same issue and guide: the second finds the row made and does nothing
      await tx.knowledgeOffer.createMany({
        data: [
          {
            repairIssueId: issueId,
            entryId: entry.id,
            entryVersion: entry.version,
            source: o.source,
            surface: o.surface,
            rank: o.rank,
            shownById,
          },
        ],
        skipDuplicates: true,
      });
    } else if (o.rank < existing.rank) {
      await tx.knowledgeOffer.update({
        where: { id: existing.id },
        data: { rank: o.rank },
      });
    }
  }
}

/**
 * The issue links fix `to` (from `from`, which may be null); `to` null is an unlink.
 * To's row becomes PICKED (from PENDING or SKIPPED) and every other PENDING row SKIPPED; the
 * row of the fix left behind goes PICKED to SKIPPED. A fix linked without being offered
 * gets no row.
 */
export async function offersOnLink(
  tx: Prisma.TransactionClient,
  issueId: string,
  to: string | null,
  from: string | null,
  now = new Date(),
) {
  if (from && from !== to) {
    await tx.knowledgeOffer.updateMany({
      where: {
        repairIssueId: issueId,
        entryId: from,
        outcome: OfferOutcome.PICKED,
      },
      data: { outcome: OfferOutcome.SKIPPED, resolvedAt: now },
    });
  }
  if (!to) return;
  await tx.knowledgeOffer.updateMany({
    where: {
      repairIssueId: issueId,
      entryId: to,
      outcome: { in: [OfferOutcome.PENDING, OfferOutcome.SKIPPED] },
    },
    data: { outcome: OfferOutcome.PICKED, resolvedAt: now },
  });
  await tx.knowledgeOffer.updateMany({
    where: {
      repairIssueId: issueId,
      entryId: { not: to },
      outcome: OfferOutcome.PENDING,
    },
    data: { outcome: OfferOutcome.SKIPPED, resolvedAt: now },
  });
}

/** Sent for verification, or closed by any path: a linked issue settles as a link, else PENDING skips. */
export async function offersOnSettle(
  tx: Prisma.TransactionClient,
  issues: Array<{ id: string; knowledgeEntryId: string | null }>,
  now = new Date(),
) {
  for (const issue of issues) {
    await offersOnLink(tx, issue.id, issue.knowledgeEntryId, null, now);
  }
}

/** Ticket cancelled: PENDING rows are VOID; PICKED and SKIPPED stay. */
export async function offersOnCancel(
  tx: Prisma.TransactionClient,
  ticketId: string,
  now = new Date(),
) {
  await tx.knowledgeOffer.updateMany({
    where: {
      outcome: OfferOutcome.PENDING,
      repairIssue: { repairTicketId: ticketId },
    },
    data: { outcome: OfferOutcome.VOID, resolvedAt: now },
  });
}
