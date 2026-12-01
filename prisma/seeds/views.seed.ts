import { PrismaClient } from '@prisma/client';
import { CHIEF, VRMS_ADMIN, type SeedPerson } from './shared-ids';

// Spec 0037, AC-15 and AC-16: the Chief and the Admin have opened some open tickets before, so the
// repair list's "changed since you last opened it" dot shows in the demo. About half of each
// person's tickets were opened before another person's newest change (dot), the rest after it (no
// dot). No random draws, so every seed after this one is unchanged.

const MIN = 60_000;
const PER_PERSON = 8;

async function seedFor(prisma: PrismaClient, person: SeedPerson, now: number) {
  const tickets = await prisma.repairTicket.findMany({
    where: {
      repairStatus: {
        in: ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'FOR_VERIFICATION'],
      },
    },
    orderBy: [{ lastActivityAt: 'desc' }, { id: 'asc' }],
    take: 40,
    select: { id: true },
  });
  let rows = 0;
  let dots = 0;
  for (const ticket of tickets) {
    if (rows >= PER_PERSON) break;
    const audits = await prisma.auditLog.findMany({
      where: { repairTicketId: ticket.id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { createdAt: true, actorUserId: true },
    });
    const newestByOthers = audits.find((a) => a.actorUserId !== person.id);
    if (!newestByOthers) continue;
    // Alternate: a dot needs an older row to have been the last one seen
    const wantDot = rows % 2 === 0;
    const before = audits.find((a) => a.createdAt < newestByOthers.createdAt);
    let lastSeenAt: number;
    if (wantDot && before) {
      lastSeenAt = +before.createdAt + MIN;
      if (lastSeenAt >= +newestByOthers.createdAt)
        lastSeenAt = +before.createdAt;
      dots += 1;
    } else {
      lastSeenAt = Math.min(+newestByOthers.createdAt + 5 * MIN, now);
    }
    await prisma.ticketView.create({
      data: {
        userId: person.id,
        repairTicketId: ticket.id,
        lastSeenAt: new Date(lastSeenAt),
      },
    });
    rows += 1;
  }
  return { rows, dots };
}

export async function seedTicketViews(prisma: PrismaClient, now: number) {
  const chief = await seedFor(prisma, CHIEF, now);
  const admin = await seedFor(prisma, VRMS_ADMIN, now);
  console.log(
    `  Ticket views: ${chief.rows + admin.rows} (${chief.dots + admin.dots} with a change since)\n`,
  );
}
