import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { outOfDate } from './suggestion-rules';

/**
 * Use this fix on a suggestion (spec 0042, AC-11), inside the link's transaction and before it
 * writes. The suggestion must be the issue's current one, a Known fix, for the entry in the body,
 * and not out of date; otherwise 409 `SUGGESTION_STALE`. Stamps acceptedAt and the accepter.
 */
export async function acceptSuggestion(
  tx: Prisma.TransactionClient,
  input: {
    suggestionId: string;
    issueId: string;
    entryId: string | null;
    embedModel: string;
    user: { sub: string; name?: string | null; email: string };
    now: Date;
  },
): Promise<void> {
  const stale = () =>
    new ConflictException({
      statusCode: 409,
      code: 'SUGGESTION_STALE',
      message: 'This suggestion changed. Look at the updated one.',
    });
  const suggestion = await tx.aiIssueSuggestion.findFirst({
    where: { id: input.suggestionId, repairIssueId: input.issueId },
    include: {
      knowledgeEntry: { select: { status: true, version: true } },
      repairIssue: { select: { description: true, knowledgeEntryId: true } },
    },
  });
  if (
    !suggestion ||
    !suggestion.isCurrent ||
    suggestion.kind !== 'KNOWN_FIX' ||
    !input.entryId ||
    suggestion.knowledgeEntryId !== input.entryId ||
    outOfDate(
      suggestion,
      suggestion.repairIssue,
      suggestion.knowledgeEntry,
      input.embedModel,
    )
  ) {
    throw stale();
  }
  await tx.aiIssueSuggestion.updateMany({
    where: { id: suggestion.id, acceptedAt: null },
    data: {
      acceptedAt: input.now,
      acceptedByUserId: input.user.sub,
      acceptedByName: input.user.name || input.user.email,
    },
  });
}
