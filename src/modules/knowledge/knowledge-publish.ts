import { BadRequestException } from '@nestjs/common';
import { FeedbackKind, FixFeedbackReason, Prisma } from '@prisma/client';
import type { NotificationsService } from '../notifications/notifications.service';
import { personActor } from '../notifications/notifications.service';
import { actorFields } from '../vrms/audit-events';
import type { JwtUser } from './knowledge-actor';
import {
  EntryContent,
  entryColumns,
  refreshSearch,
  writeChildren,
} from './knowledge-content';
import { switchUntouchedCopies } from './knowledge-switch';

// Spec 0044, AC-26: publish and restore, inside the caller's transaction after its stale check.

type Db = Prisma.TransactionClient;

export function addMonths(from: Date, months: number) {
  const d = new Date(from);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}

export type PublishInput = {
  entryId: string;
  content: EntryContent;
  currentVersion: number | null;
  note: string | null;
  fixesFlagIds: string[];
  reviewMonths: number;
  user: JwtUser;
};

export async function publishContent(
  tx: Db,
  notifications: NotificationsService,
  input: PublishInput,
) {
  const { entryId, content, note, user } = input;
  const version = (input.currentVersion ?? 0) + 1;
  const now = new Date();

  const unsafe = await tx.knowledgeFeedback.findMany({
    where: {
      entryId,
      handledAt: null,
      kind: FeedbackKind.FLAG,
      reason: FixFeedbackReason.UNSAFE,
    },
    select: { id: true, createdById: true },
  });
  if (unsafe.length > 0 && !note) {
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      message: ['Say what changed: this guide is flagged unsafe.'],
      field: 'note',
    });
  }

  await tx.knowledgeEntry.update({
    where: { id: entryId },
    data: {
      ...entryColumns(content),
      version,
      reviewBy: addMonths(now, input.reviewMonths),
      updatedByEmail: user.email,
    },
  });
  await writeChildren(tx, entryId, content);
  const actor = actorFields(user);
  await tx.knowledgeEntryVersion.create({
    data: {
      entryId,
      number: version,
      content: content,
      note,
      publishedById: user.sub,
      publishedByName: actor.actorName,
      publishedByEmail: user.email,
      publishedAt: now,
    },
  });

  // Open feedback is answered by the new version; Unsafe flags only when ticked
  const handled = {
    handledAt: now,
    handledById: user.sub,
    handledByName: actor.actorName,
  };
  await tx.knowledgeFeedback.updateMany({
    where: {
      entryId,
      handledAt: null,
      NOT: { kind: FeedbackKind.FLAG, reason: FixFeedbackReason.UNSAFE },
    },
    data: { ...handled, handledNote: `Handled in v${version}` },
  });
  const fixed = unsafe.filter((f) => input.fixesFlagIds.includes(f.id));
  if (fixed.length > 0) {
    await tx.knowledgeFeedback.updateMany({
      where: { id: { in: fixed.map((f) => f.id) } },
      data: { ...handled, handledNote: note },
    });
  }

  await tx.knowledgeEntryDraft.deleteMany({ where: { entryId } });
  await refreshSearch(tx, [entryId]);
  const switchedIssues = await switchUntouchedCopies(
    tx,
    { id: entryId, name: content.name, version, steps: content.steps },
    user,
  );
  await notifications.notify(
    tx,
    personActor(user),
    fixed.map((f) => ({
      type: 'knowledge.flag_outcome' as const,
      data: {
        recipientUserId: f.createdById,
        entryId,
        guideName: content.name,
        version,
        reason: note,
      },
    })),
  );
  return { version, switchedIssues };
}
