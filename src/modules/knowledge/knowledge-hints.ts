import { SuggestionKind, SuggestionStatus } from '@prisma/client';
import { PrismaService } from '../../shared/prisma.service';
import { findIssueGroups } from './knowledge-grouping';

// VRMS spec 0035, AC-37: what the phone needs to decide whether to offer a suggestion.

export type KnowledgeHint = {
  recurringCount: number;
  recurring: boolean;
  suggestionOpen: boolean;
};

export const GROUP_CACHE_MS = 5 * 60 * 1000;

type Sizes = Map<string, number>;

// One entry per database client, so one per running app
const cache = new WeakMap<
  PrismaService,
  { at: number; sizes: Promise<Sizes> }
>();

/** Issue id to the size of its group of similar unlinked issues, one alone included. */
function groupSizes(prisma: PrismaService): Promise<Sizes> {
  const held = cache.get(prisma);
  if (held && Date.now() - held.at < GROUP_CACHE_MS) return held.sizes;
  // Every group, whatever its size: the count must not depend on the minimum
  const sizes = findIssueGroups(prisma, 1, Number.MAX_SAFE_INTEGER).then(
    (groups) =>
      new Map(groups.flatMap((ids) => ids.map((id) => [id, ids.length]))),
  );
  const entry = { at: Date.now(), sizes };
  cache.set(prisma, entry);
  // A failed run is not kept
  sizes.catch(() => {
    if (cache.get(prisma) === entry) cache.delete(prisma);
  });
  return sizes;
}

export async function loadKnowledgeHints(
  prisma: PrismaService,
  issues: { id: string; knowledgeEntryId: string | null }[],
  minSize: number,
): Promise<Map<string, KnowledgeHint>> {
  if (issues.length === 0) return new Map();
  const entryIds = issues.flatMap((i) =>
    i.knowledgeEntryId ? [i.knowledgeEntryId] : [],
  );
  const [sizes, open] = await Promise.all([
    issues.some((i) => !i.knowledgeEntryId)
      ? groupSizes(prisma)
      : Promise.resolve<Sizes>(new Map()),
    // Never cached: a suggestion just sent must show at once
    prisma.knowledgeSuggestion.findMany({
      where: {
        status: SuggestionStatus.OPEN,
        OR: [
          { repairIssueId: { in: issues.map((i) => i.id) } },
          { kind: SuggestionKind.CHANGE, entryId: { in: entryIds } },
        ],
      },
      select: { kind: true, entryId: true, repairIssueId: true },
    }),
  ]);

  return new Map(
    issues.map((issue) => {
      const recurringCount = issue.knowledgeEntryId
        ? 0
        : (sizes.get(issue.id) ?? 0);
      return [
        issue.id,
        {
          recurringCount,
          recurring: recurringCount >= minSize,
          suggestionOpen: open.some(
            (s) =>
              s.repairIssueId === issue.id ||
              (s.kind === SuggestionKind.CHANGE &&
                issue.knowledgeEntryId !== null &&
                s.entryId === issue.knowledgeEntryId),
          ),
        },
      ];
    }),
  );
}
