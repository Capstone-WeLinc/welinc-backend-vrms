import { randomUUID } from 'crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import {
  type AuditEventData,
  transferApprovedEvent,
  transferRejectedEvent,
  transferRequestedEvent,
} from '../../src/modules/vrms/audit-events';
import { CHIEF, seedActor } from './shared-ids';
import { HOUR } from './random';

// Spec 0034, AC-12 and AC-13: one waiting, one approved and one rejected handoff request on open
// tickets that already have a mechanic. No random draws, so every seed after this one is unchanged.

const id = (n: number) =>
  `5eed0034-0000-4000-8000-${String(n).padStart(12, '0')}`;

const row = (
  repairTicketId: string,
  actor: {
    actorUserId: string | null;
    actorName: string;
    actorEmail: string | null;
    actorRole: string | null;
  },
  event: AuditEventData,
  at: number,
): Prisma.AuditLogCreateManyInput => ({
  id: randomUUID(),
  repairTicketId,
  ...actor,
  action: event.action,
  changes: event.changes,
  note: event.note,
  createdAt: new Date(at),
});

type Plan = {
  n: number;
  outcome: 'PENDING' | 'APPROVED' | 'REJECTED';
  reason: string;
  note: string | null;
  /** Where in the ticket's assigned-to-now span the request was made. */
  at: number;
  rejection?: string;
};

const PLANS: Plan[] = [
  {
    n: 1,
    outcome: 'PENDING',
    reason: 'Leave or off shift',
    note: 'Out from tomorrow for a family matter. The brake work is half done and the notes are on the ticket.',
    at: 0.8,
  },
  {
    n: 2,
    outcome: 'APPROVED',
    reason: 'Needs other skills or tools',
    note: 'The fault is in the transmission control unit and I have no scan tool for it.',
    at: 0.4,
  },
  {
    n: 3,
    outcome: 'REJECTED',
    reason: 'Too much work',
    note: 'Four tickets on my bay this week.',
    at: 0.55,
    rejection:
      'Nobody else is free before Thursday and this one is due Wednesday. Please keep it.',
  },
];

export async function seedTransfers(prisma: PrismaClient, now: number) {
  const reasons = await prisma.lookupValue.findMany({
    where: { list: 'transfer_reason' },
  });
  const tickets = await prisma.repairTicket.findMany({
    where: { repairStatus: { in: ['ASSIGNED', 'IN_PROGRESS'] } },
    include: { assignments: { include: { mechanic: true } } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const mechanics = await prisma.mechanic.findMany({
    where: { isActive: true, assignable: true },
    orderBy: { id: 'asc' },
  });
  const used = new Set<string>();
  let waitingTicket: string | undefined;
  const counts = { PENDING: 0, APPROVED: 0, REJECTED: 0 };

  for (const plan of PLANS) {
    const reason = reasons.find((r) => r.name === plan.reason);
    let t = tickets.find(
      (x) =>
        !used.has(x.id) &&
        x.assignments.length > 0 &&
        // an approval needs someone free to take it
        (plan.outcome !== 'APPROVED' ||
          mechanics.some(
            (m) => !x.assignments.some((a) => a.mechanicId === m.id),
          )),
    );
    // A small fleet may have too few open tickets: an earlier rejected request can sit on the
    // ticket that has the waiting one now (only one request waits at a time)
    const reused = !t && plan.outcome === 'REJECTED';
    if (reused) t = tickets.find((x) => x.id === waitingTicket);
    if (!reason || !t) continue;
    used.add(t.id);
    if (plan.outcome === 'PENDING') waitingTicket = t.id;
    const slot = t.assignments[0];
    const from = Math.max(+t.createdAt, +slot.assignedAt) + HOUR;
    const to = now - 2 * HOUR;
    if (to <= from) continue;
    const requestedAt = Math.round(
      from + (reused ? 0.2 : plan.at) * (to - from),
    );
    const decidedAt =
      plan.outcome === 'PENDING' ? null : requestedAt + 3 * HOUR;
    if (decidedAt && decidedAt > now) continue;
    const requester = slot.mechanic;
    const requesterUserId = requester.authUserId;
    const replacement =
      plan.outcome === 'APPROVED'
        ? mechanics.find(
            (m) => !t.assignments.some((a) => a.mechanicId === m.id),
          )!
        : null;

    await prisma.transferRequest.create({
      data: {
        id: id(plan.n),
        repairTicketId: t.id,
        mechanicId: requester.id,
        requestedByUserId: requesterUserId,
        requestedByName: requester.name,
        reasonId: reason.id,
        note: plan.note,
        status: plan.outcome,
        decidedByUserId: decidedAt ? CHIEF.id : null,
        decidedByName: decidedAt ? CHIEF.name : null,
        decisionReason: plan.rejection ?? null,
        replacementMechanicId: replacement?.id ?? null,
        createdAt: new Date(requestedAt),
        decidedAt: decidedAt ? new Date(decidedAt) : null,
      },
    });
    const audits: Prisma.AuditLogCreateManyInput[] = [
      row(
        t.id,
        {
          actorUserId: requesterUserId,
          actorName: requester.name,
          actorEmail: requester.email,
          actorRole: requester.role,
        },
        transferRequestedEvent(requester.name, reason.name, null, plan.note),
        requestedAt,
      ),
    ];
    if (decidedAt) {
      const chief = seedActor(CHIEF.email);
      audits.push(
        row(
          t.id,
          chief,
          replacement
            ? transferApprovedEvent(requester.name, replacement.name)
            : transferRejectedEvent(requester.name, plan.rejection!),
          decidedAt,
        ),
      );
    }
    await prisma.auditLog.createMany({ data: audits });
    if (replacement) {
      // The approval swaps the assignment: the requester leaves, the replacement is added by the Chief
      await prisma.ticketAssignment.deleteMany({
        where: { repairTicketId: t.id, mechanicId: requester.id },
      });
      await prisma.ticketAssignment.create({
        data: {
          repairTicketId: t.id,
          mechanicId: replacement.id,
          assignedAt: new Date(decidedAt!),
          assignedByUserId: CHIEF.id,
          assignedByName: CHIEF.name,
        },
      });
    }
    const last = decidedAt ?? requestedAt;
    await prisma.repairTicket.update({
      where: { id: t.id },
      data: { lastActivityAt: new Date(Math.max(+t.lastActivityAt, last)) },
    });
    counts[plan.outcome]++;
  }
  console.log(`  Transfer requests: ${JSON.stringify(counts)}\n`);
}
