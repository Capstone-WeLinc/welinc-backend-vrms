import { randomUUID } from 'crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import {
  type AuditEventData,
  transferApprovedEvent,
  transferRejectedEvent,
  transferRequestedEvent,
} from '../../src/modules/vrms/audit-events';
import { chiefOf, seedActor } from './shared-ids';
import { HOUR } from './random';
import type { Handoff, ShowcaseTicket } from './repairs.seed';
import { DEMO_MECHANICS } from './showcase';

// Spec 0034, AC-12 and AC-13, and spec 0032's demo showcase: each demo mechanic has one request
// waiting and one rejected on its showcase tickets, and the handoffs the repair story already
// played (approved) get their rows. No random draws, so every seed after this one is unchanged.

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

const WAITING = [
  {
    reason: 'Leave or off shift',
    note: 'Out from tomorrow for a family matter. The notes are on the ticket.',
  },
  {
    reason: 'Needs other skills or tools',
    note: 'This one needs the scan tool and I have not used it on this model.',
  },
  { reason: 'Too much work', note: 'Several jobs on my bay this week.' },
];
const REJECTION = 'Nobody else is free before this one is due. Please keep it.';
const APPROVED_REASON = 'Needs other skills or tools';

export async function seedTransfers(
  prisma: PrismaClient,
  now: number,
  showcase: ShowcaseTicket[],
  handoffs: Handoff[],
) {
  const reasons = await prisma.lookupValue.findMany({
    where: { list: 'transfer_reason' },
  });
  const mechanics = new Map(
    (await prisma.mechanic.findMany()).map((m) => [m.id, m]),
  );
  const counts = { PENDING: 0, APPROVED: 0, REJECTED: 0 };
  let n = 0;

  const write = async (args: {
    ticketId: string;
    mechanicId: string;
    status: keyof typeof counts;
    reasonName: string;
    note: string | null;
    requestedAt: number;
    decidedAt: number | null;
    chiefEmail?: string;
    replacementId?: string;
  }) => {
    const reason = reasons.find((r) => r.name === args.reasonName);
    const requester = mechanics.get(args.mechanicId);
    if (!reason || !requester) return;
    // Spec 0046: the ticket's own garage chief decides, never another garage's
    const { garage } = await prisma.repairTicket.findUniqueOrThrow({
      where: { id: args.ticketId },
      select: { garage: { select: { name: true } } },
    });
    const chief = seedActor(args.chiefEmail ?? chiefOf(garage.name));
    const replacement = args.replacementId
      ? mechanics.get(args.replacementId)
      : undefined;
    const decided = args.decidedAt != null;
    await prisma.transferRequest.create({
      data: {
        id: id(++n),
        repairTicketId: args.ticketId,
        mechanicId: requester.id,
        requestedByUserId: requester.authUserId,
        requestedByName: requester.name,
        reasonId: reason.id,
        note: args.note,
        status: args.status,
        decidedByUserId: decided ? chief.actorUserId : null,
        decidedByName: decided ? chief.actorName : null,
        decisionReason: args.status === 'REJECTED' ? REJECTION : null,
        replacementMechanicId: replacement?.id ?? null,
        createdAt: new Date(args.requestedAt),
        decidedAt: decided ? new Date(args.decidedAt!) : null,
      },
    });
    const audits: Prisma.AuditLogCreateManyInput[] = [
      row(
        args.ticketId,
        {
          actorUserId: requester.authUserId,
          actorName: requester.name,
          actorEmail: requester.email,
          actorRole: requester.role,
        },
        transferRequestedEvent(requester.name, reason.name, null, args.note),
        args.requestedAt,
      ),
    ];
    if (decided) {
      audits.push(
        row(
          args.ticketId,
          chief,
          args.status === 'APPROVED'
            ? transferApprovedEvent(requester.name, replacement?.name ?? null)
            : transferRejectedEvent(requester.name, REJECTION),
          args.decidedAt!,
        ),
      );
    }
    await prisma.auditLog.createMany({ data: audits });
    const ticket = await prisma.repairTicket.findUniqueOrThrow({
      where: { id: args.ticketId },
      select: { lastActivityAt: true },
    });
    await prisma.repairTicket.update({
      where: { id: args.ticketId },
      data: {
        lastActivityAt: new Date(
          Math.max(+ticket.lastActivityAt, args.decidedAt ?? args.requestedAt),
        ),
      },
    });
    counts[args.status]++;
  };

  // The assignments already stand as after the approval
  for (const h of handoffs) {
    await write({
      ticketId: h.ticketId,
      mechanicId: h.fromId,
      status: 'APPROVED',
      reasonName: APPROVED_REASON,
      note: null,
      requestedAt: h.requestedAt,
      decidedAt: h.decidedAt,
      chiefEmail: h.chiefEmail,
      replacementId: h.toId,
    });
  }

  // One waiting request per ticket (spec 0034), only on work not yet sent for checking
  const waiting = new Set<string>();
  const askable = showcase.filter((t) =>
    ['IN_PROGRESS', 'DUE_TODAY', 'LATE', 'DUE_LATER'].includes(t.state),
  );
  const demos = DEMO_MECHANICS.map((email) =>
    [...mechanics.values()].find((m) => m.email === email),
  ).filter((m): m is NonNullable<typeof m> => !!m);
  for (const [i, demo] of demos.entries()) {
    const mine = askable.filter((t) => t.mechanicIds.includes(demo.id));
    const pending = [...mine].reverse().find((t) => !waiting.has(t.ticketId));
    if (pending) {
      waiting.add(pending.ticketId);
      const ask = WAITING[i % WAITING.length];
      await write({
        ticketId: pending.ticketId,
        mechanicId: demo.id,
        status: 'PENDING',
        reasonName: ask.reason,
        note: ask.note,
        requestedAt: now - (i + 1) * 12 * 60_000,
        decidedAt: null,
      });
    }
    const other = mine.find((t) => t !== pending);
    if (other) {
      await write({
        ticketId: other.ticketId,
        mechanicId: demo.id,
        status: 'REJECTED',
        reasonName: 'Too much work',
        note: 'Several jobs on my bay this week.',
        requestedAt: now - 3 * HOUR - i * 10 * 60_000,
        decidedAt: now - 2 * HOUR - i * 10 * 60_000,
      });
    }
  }
  console.log(`  Transfer requests: ${JSON.stringify(counts)}\n`);
}
