import { FeedbackKind, FixFeedbackReason, Prisma } from '@prisma/client';
import { headline, loadUses, daysAgo } from './knowledge-headline';
import { loadUsualUnitCosts } from './knowledge-part-costs';

// Spec 0044 AC-24, AC-34, AC-35, AC-36: what each linked issue of a ticket carries from its fix.

type Db = Prisma.TransactionClient;

export type TicketKnowledge = {
  knowledgeVersion: number | null;
  knowledgeLatestVersion: number | null;
  knowledgeHeadline: { percent: number | null; label: string } | null;
  knowledgeUnsafe: { flaggedAt: Date; note: string | null } | null;
  /** The fix's part lines, for Add typical parts. usualUnitCost only for cost holders. */
  knowledgeParts: Array<{
    id: string;
    name: string;
    quantity: number;
    partNumber: string | null;
    usualUnitCost?: number | null;
    alreadyAdded: boolean;
  }>;
};

export async function loadTicketKnowledge(
  db: Db,
  input: {
    issues: {
      id: string;
      knowledgeEntryId: string | null;
      knowledgeVersion: number | null;
    }[];
    addedLineIds: Set<string>;
    costs: boolean;
    minUses: number;
    minSamples: number;
  },
): Promise<Map<string, TicketKnowledge>> {
  const out = new Map<string, TicketKnowledge>();
  const entryIds = [
    ...new Set(
      input.issues.flatMap((i) =>
        i.knowledgeEntryId ? [i.knowledgeEntryId] : [],
      ),
    ),
  ];
  if (entryIds.length === 0) return out;
  const [entries, uses, flags] = await Promise.all([
    db.knowledgeEntry.findMany({
      where: { id: { in: entryIds } },
      select: {
        id: true,
        version: true,
        parts: {
          orderBy: { position: 'asc' },
          select: {
            id: true,
            name: true,
            quantity: true,
            partNumber: true,
            estimatedUnitCost: true,
          },
        },
      },
    }),
    loadUses(db, entryIds, daysAgo(365)),
    db.knowledgeFeedback.findMany({
      where: {
        entryId: { in: entryIds },
        kind: FeedbackKind.FLAG,
        reason: FixFeedbackReason.UNSAFE,
        handledAt: null,
      },
      orderBy: { createdAt: 'asc' },
      select: { entryId: true, createdAt: true, note: true },
    }),
  ]);
  const usual = input.costs
    ? await loadUsualUnitCosts(
        db,
        entries.flatMap((e) =>
          e.parts.map((p) => ({
            id: p.id,
            estimatedUnitCost:
              p.estimatedUnitCost === null ? null : Number(p.estimatedUnitCost),
          })),
        ),
        input.minSamples,
      )
    : null;
  const byEntry = new Map(entries.map((e) => [e.id, e]));
  for (const issue of input.issues) {
    const entry = issue.knowledgeEntryId
      ? byEntry.get(issue.knowledgeEntryId)
      : undefined;
    if (!entry) continue;
    const percent = headline(uses.get(entry.id) ?? [], input.minUses);
    const flag = flags.find((f) => f.entryId === entry.id);
    out.set(issue.id, {
      knowledgeVersion: issue.knowledgeVersion,
      knowledgeLatestVersion: entry.version,
      knowledgeHeadline: {
        percent,
        label:
          percent === null
            ? 'Not enough uses yet'
            : `${percent}% fixed first time`,
      },
      knowledgeUnsafe: flag
        ? { flaggedAt: flag.createdAt, note: flag.note }
        : null,
      knowledgeParts: entry.parts.map((p) => ({
        id: p.id,
        name: p.name,
        quantity: p.quantity,
        partNumber: p.partNumber,
        ...(usual ? { usualUnitCost: usual.get(p.id) ?? null } : {}),
        alreadyAdded: input.addedLineIds.has(p.id),
      })),
    });
  }
  return out;
}
