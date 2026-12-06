import { Prisma, RepairStatus } from '@prisma/client';
import {
  auditData,
  knowledgeUpdatedEvent,
  SYSTEM_ACTOR,
} from '../vrms/audit-events';
import type { JwtUser } from './knowledge-actor';

// Spec 0044, AC-34: after a publish, a ticket copy moves to the new version by itself only before
// work starts on its ticket and while nobody has touched it.

export type CopyFacts = {
  repairStatus: RepairStatus;
  workStartedAt: Date | null;
  steps: { text: string; checkedAt: Date | null; origin: string }[];
  /** The steps of the version the copy names; null when there is no such version. */
  versionSteps: string[] | null;
};

export function switchesItself(copy: CopyFacts): boolean {
  if (
    copy.repairStatus === RepairStatus.CLOSED ||
    copy.repairStatus === RepairStatus.CANCELLED ||
    copy.workStartedAt
  ) {
    return false;
  }
  const { steps, versionSteps } = copy;
  return (
    versionSteps !== null &&
    steps.length === versionSteps.length &&
    steps.every(
      (s, i) =>
        !s.checkedAt && s.origin !== 'ADDED' && s.text === versionSteps[i],
    )
  );
}

/** Runs inside the publish transaction. Returns how many issues switched. */
export async function switchUntouchedCopies(
  tx: Prisma.TransactionClient,
  entry: { id: string; name: string; version: number; steps: string[] },
  user: JwtUser,
): Promise<number> {
  const where: Prisma.RepairIssueWhereInput = {
    knowledgeEntryId: entry.id,
    knowledgeVersion: { lt: entry.version },
    repairTicket: {
      workStartedAt: null,
      repairStatus: { notIn: [RepairStatus.CLOSED, RepairStatus.CANCELLED] },
    },
  };
  const found = await tx.repairIssue.findMany({
    where,
    select: { id: true, repairTicketId: true },
  });
  if (found.length === 0) return 0;
  // The ticket row locks a status move and a step tick take, then read again under them
  const ticketIds = [...new Set(found.map((i) => i.repairTicketId))].sort();
  await tx.$queryRaw`
    SELECT id FROM repair_tickets WHERE id = ANY(${ticketIds}::uuid[]) ORDER BY id FOR UPDATE`;
  const issues = await tx.repairIssue.findMany({
    where,
    select: {
      id: true,
      repairTicketId: true,
      knowledgeVersion: true,
      repairTicket: { select: { repairStatus: true, workStartedAt: true } },
      steps: {
        orderBy: { position: 'asc' },
        select: { text: true, checkedAt: true, origin: true },
      },
    },
  });
  const versions = new Map(
    (
      await tx.knowledgeEntryVersion.findMany({
        where: { entryId: entry.id },
        select: { number: true, content: true },
      })
    ).map((v) => [v.number, (v.content as { steps: string[] }).steps]),
  );

  const now = new Date();
  let switched = 0;
  for (const issue of issues) {
    const from = issue.knowledgeVersion!;
    const untouched = switchesItself({
      ...issue.repairTicket,
      steps: issue.steps,
      versionSteps: versions.get(from) ?? null,
    });
    if (!untouched) continue;
    // Spec 0023: the checklist lock first, so an open Edit steps dialog gets 409
    await tx.repairIssue.update({
      where: { id: issue.id },
      data: {
        checklistVersion: { increment: 1 },
        knowledgeVersion: entry.version,
      },
    });
    await tx.repairIssueStep.deleteMany({ where: { repairIssueId: issue.id } });
    await tx.repairIssueStep.createMany({
      data: entry.steps.map((text, i) => ({
        repairIssueId: issue.id,
        position: i + 1,
        text,
      })),
    });
    await tx.auditLog.create({
      data: {
        repairTicketId: issue.repairTicketId,
        ...auditData(
          SYSTEM_ACTOR,
          knowledgeUpdatedEvent(issue.id, entry, from, user),
          now,
        ),
      },
    });
    await tx.repairTicket.updateMany({
      where: { id: issue.repairTicketId },
      data: { lastActivityAt: now },
    });
    switched += 1;
  }
  return switched;
}
