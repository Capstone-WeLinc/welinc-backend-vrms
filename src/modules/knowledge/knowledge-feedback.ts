import { FeedbackKind, FixFeedbackReason, Prisma } from '@prisma/client';

// Spec 0044 AC-33: one open NOT_FOLLOWED row per issue; a second tap updates it.

export type FeedbackAuthor = {
  createdById: string;
  createdByName: string | null;
  createdByEmail: string;
};

export async function saveNotFollowed(
  db: Prisma.TransactionClient,
  input: {
    issueId: string;
    entryId: string;
    entryVersion: number;
    reason: FixFeedbackReason;
    note: string | null;
    author: FeedbackAuthor;
  },
) {
  const open = await db.knowledgeFeedback.findFirst({
    where: {
      repairIssueId: input.issueId,
      kind: FeedbackKind.NOT_FOLLOWED,
      handledAt: null,
    },
    select: { id: true },
  });
  if (open) {
    return db.knowledgeFeedback.update({
      where: { id: open.id },
      data: {
        reason: input.reason,
        note: input.note,
        entryVersion: input.entryVersion,
      },
    });
  }
  return db.knowledgeFeedback.create({
    data: {
      entryId: input.entryId,
      entryVersion: input.entryVersion,
      repairIssueId: input.issueId,
      kind: FeedbackKind.NOT_FOLLOWED,
      reason: input.reason,
      note: input.note,
      ...input.author,
    },
  });
}
