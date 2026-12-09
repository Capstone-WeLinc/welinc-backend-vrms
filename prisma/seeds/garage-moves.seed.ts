import { Prisma, PrismaClient, RepairStatus } from '@prisma/client';
import {
  garageEvent,
  mechanicsChangedEvent,
  type AuditEventData,
} from '../../src/modules/vrms/audit-events';
import { CHIEF_AT, NAMED_MECHANICS, seedActor } from './shared-ids';

// Spec 0046, AC-28: people working in garages they were lent to, and tickets passed to another
// garage. It runs after the repairs, once every garage has its crew, and draws nothing random, so
// the stories under it never move. It leaves tickets of the demo logins alone, so the showcase
// stays as built. Each Chief only ever moves a ticket out of their own garage, and nothing here
// is signed off, so the sign off lock (nobody verifies in another garage) still holds.

const GARAGES = ['Sta. Rosa', 'Marikina', 'Pulilan'] as const;
const MIN = 60_000;
const OPEN_STATUSES: RepairStatus[] = [
  RepairStatus.OPEN,
  RepairStatus.ASSIGNED,
  RepairStatus.IN_PROGRESS,
  RepairStatus.ON_HOLD,
];

/** What the three moves are: one per garage out, each a different case of AC-17. */
const MOVES: {
  from: (typeof GARAGES)[number];
  to: (typeof GARAGES)[number];
  status: RepairStatus;
  keep: boolean;
  reason: string;
}[] = [
  {
    // nothing assigned yet, so only the garage changes
    from: 'Sta. Rosa',
    to: 'Marikina',
    status: RepairStatus.OPEN,
    keep: true,
    reason:
      'Both lifts at Sta. Rosa are taken until Friday. Marikina has a free bay today.',
  },
  {
    // waiting on a part the other garage has; the mechanic goes along (borrowed there)
    from: 'Marikina',
    to: 'Pulilan',
    status: RepairStatus.ON_HOLD,
    keep: true,
    reason:
      'The truck was towed to Pulilan, which stocks the part we are waiting on.',
  },
  {
    // the work moves, the crew stays home
    from: 'Pulilan',
    to: 'Sta. Rosa',
    status: RepairStatus.ON_HOLD,
    keep: false,
    reason:
      'Sta. Rosa has the alignment rig. Pulilan will not be sending a mechanic along.',
  },
];

type Row = Prisma.RepairTicketGetPayload<{
  include: {
    garage: true;
    assignments: { include: { mechanic: true } };
    auditLogs: { select: { createdAt: true }; take: 1 };
  };
}>;

export async function seedGarageMoves(prisma: PrismaClient, now: number) {
  console.log('Lending mechanics and moving tickets between garages...');
  const demoIds = new Set(NAMED_MECHANICS.map((m) => m.id));
  const [garages, mechanics, tickets, waiting] = await Promise.all([
    prisma.garage.findMany({ where: { deletedAt: null } }),
    prisma.mechanic.findMany({
      where: { isActive: true, assignable: true, role: 'MECHANIC' },
      orderBy: { name: 'asc' },
    }),
    prisma.repairTicket.findMany({
      where: { repairStatus: { in: OPEN_STATUSES } },
      include: {
        garage: true,
        assignments: { include: { mechanic: true } },
        auditLogs: {
          select: { createdAt: true },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    }),
    prisma.transferRequest.findMany({
      where: { status: 'PENDING' },
      select: { repairTicketId: true },
    }),
  ]);
  const garageId = new Map(garages.map((g) => [g.name, g.id]));
  const hasWaiting = new Set(waiting.map((w) => w.repairTicketId));
  // A ticket these moves may touch: nobody with a demo login or a Chief role on it, no waiting
  // transfer request, and its last audit row is earlier than the time a move would be stamped
  const plain = (t: Row) =>
    !hasWaiting.has(t.id) &&
    t.auditLogs.length > 0 &&
    t.assignments.every(
      (a) =>
        !demoIds.has(a.mechanic.authUserId) && a.mechanic.role === 'MECHANIC',
    );
  const used = new Set<string>();
  const audits: Prisma.AuditLogCreateManyInput[] = [];
  const log = (
    ticketId: string,
    at: number,
    email: string,
    event: AuditEventData,
  ) =>
    audits.push({
      repairTicketId: ticketId,
      ...seedActor(email),
      action: event.action,
      changes: event.changes as Prisma.InputJsonValue,
      note: event.note,
      createdAt: new Date(at),
    });
  /** The first fitting ticket not used yet. */
  const take = (garage: string, status: RepairStatus, wantCrew: boolean) => {
    const t = tickets.find(
      (x) =>
        !used.has(x.id) &&
        x.garage.name === garage &&
        x.repairStatus === status &&
        plain(x) &&
        wantCrew === x.assignments.length > 0,
    );
    if (t) used.add(t.id);
    return t;
  };

  // ── Lent mechanics: one extra hand on an Assigned ticket at each garage, from the next garage
  // round (Sta. Rosa from Marikina, Marikina from Pulilan, Pulilan from Sta. Rosa). The pickers
  // then read "from Marikina" and the Team section lists them at the garage they work in.
  let lent = 0;
  for (const [i, garage] of GARAGES.entries()) {
    const lender = GARAGES[(i + 1) % GARAGES.length];
    const ticket = take(garage, RepairStatus.ASSIGNED, true);
    const person = mechanics.find(
      (m) =>
        m.garageId === garageId.get(lender) &&
        !demoIds.has(m.authUserId) &&
        !ticket?.assignments.some((a) => a.mechanicId === m.id),
    );
    if (!ticket || !person) continue;
    const at = Math.min(
      ticket.auditLogs[0].createdAt.getTime() + 20 * MIN,
      now - 5 * MIN,
    );
    if (at <= ticket.auditLogs[0].createdAt.getTime()) continue;
    const chief = CHIEF_AT[garage];
    await prisma.ticketAssignment.create({
      data: {
        repairTicketId: ticket.id,
        mechanicId: person.id,
        assignedAt: new Date(at),
        ...(({ actorUserId, actorName }) => ({
          assignedByUserId: actorUserId,
          assignedByName: actorName,
        }))(seedActor(chief)),
      },
    });
    log(ticket.id, at, chief, mechanicsChangedEvent('added', [person.name]));
    await prisma.repairTicket.update({
      where: { id: ticket.id },
      data: { lastActivityAt: new Date(at) },
    });
    lent++;
  }

  // ── Moved tickets, each by the Chief of the garage it leaves, with the reason they typed
  let moved = 0;
  for (const m of MOVES) {
    const ticket = take(m.from, m.status, !(m.status === RepairStatus.OPEN));
    if (!ticket) {
      console.log(`  No ${m.status} ticket at ${m.from} to move; skipped.`);
      continue;
    }
    const last = ticket.auditLogs[0].createdAt.getTime();
    const at = Math.min(last + 25 * MIN, now - 5 * MIN);
    if (at <= last) continue;
    const chief = CHIEF_AT[m.from];
    await prisma.repairTicket.update({
      where: { id: ticket.id },
      data: {
        garageId: garageId.get(m.to)!,
        lastActivityAt: new Date(at + (m.keep ? 0 : 1)),
      },
    });
    log(ticket.id, at, chief, garageEvent(m.from, m.to, m.reason));
    if (!m.keep && ticket.assignments.length > 0) {
      await prisma.ticketAssignment.deleteMany({
        where: { repairTicketId: ticket.id },
      });
      log(
        ticket.id,
        at + 1,
        chief,
        mechanicsChangedEvent(
          'removed',
          ticket.assignments.map((a) => a.mechanic.name),
          null,
          m.reason,
        ),
      );
    }
    moved++;
  }
  await prisma.auditLog.createMany({ data: audits });
  console.log(`  ${lent} mechanics lent, ${moved} tickets moved.\n`);
}
