import { PrismaClient } from '@prisma/client';
import { CHIEF_AT, MANIFEST_PEOPLE } from './shared-ids';

// Spec 0046, AC-28: the garages each limited person handles. Each garage's Chief has that one
// garage, a parts clerk sits at each garage, one supervisor covers two garages and the other
// one, and of the people with two systems one Chief has two garages (the picker), one has one and
// one has none (the "No garage" line). Admins hold garages.all and need no rows.

export const GARAGES_OF: Record<string, string[]> = {
  ...Object.fromEntries(
    Object.entries(CHIEF_AT).map(([garage, email]) => [email, [garage]]),
  ),
  'vrms.parts@welinc.com': ['Sta. Rosa'],
  'vrms.parts2@welinc.com': ['Marikina'],
  'vrms.parts3@welinc.com': ['Pulilan'],
  'vrms.supervisor@welinc.com': ['Sta. Rosa', 'Marikina'],
  'vrms.supervisor2@welinc.com': ['Pulilan'],
  'multi.chief@welinc.com': ['Marikina', 'Pulilan'],
  'multi.mixed@welinc.com': ['Sta. Rosa'],
};

// Spec 0048 (task 10): home garages for active assignable mechanics that neither sit on a
// repair crew nor appear in CHIEF_AT. Multi-garage accounts take the first garage they hold in
// GARAGES_OF; multi.lead keeps no person_garages row (spec 0046 AC-28) but still has a home bay.
export const EXTRA_HOME_GARAGE: Record<string, string> = {
  'vrms.supervisor@welinc.com': GARAGES_OF['vrms.supervisor@welinc.com'][0],
  'vrms.supervisor2@welinc.com': GARAGES_OF['vrms.supervisor2@welinc.com'][0],
  'multi.chief@welinc.com': GARAGES_OF['multi.chief@welinc.com'][0],
  'multi.mixed@welinc.com': GARAGES_OF['multi.mixed@welinc.com'][0],
  'multi.lead@welinc.com': 'Pulilan',
  'state.locked@welinc.com': 'Marikina',
  'state.unverified@welinc.com': 'Pulilan',
};

/**
 * Runs after the directory sync, because each row needs the person's `vrms_people` row. Replaces
 * every row, so the migration's lead backfill and older runs leave nothing behind.
 */
export async function seedPersonGarages(prisma: PrismaClient) {
  console.log('Giving limited people the garages they handle...');
  const [garages, people] = await Promise.all([
    prisma.garage.findMany({
      where: { isActive: true, deletedAt: null },
      select: { id: true, name: true },
    }),
    prisma.vrmsPerson.findMany({ select: { authUserId: true } }),
  ]);
  const garageId = new Map(garages.map((g) => [g.name, g.id]));
  const present = new Set(people.map((p) => p.authUserId));
  const rows = MANIFEST_PEOPLE.flatMap((p) =>
    present.has(p.id)
      ? (GARAGES_OF[p.email] ?? []).flatMap((name) => {
          const id = garageId.get(name);
          return id ? [{ authUserId: p.id, garageId: id }] : [];
        })
      : [],
  );
  await prisma.$transaction([
    prisma.personGarage.deleteMany({}),
    prisma.personGarage.createMany({ data: rows }),
  ]);
  const holders = new Set(rows.map((r) => r.authUserId)).size;
  console.log(`  ${rows.length} garages given to ${holders} people.\n`);
}

/**
 * Spec 0048 (task 10): ensures every active assignable mechanic has a home garage (`garageId`)
 * so AC-24's garage check can assign them. Runs after `syncDirectory` and `seedGarageMoves` so
 * custom-role supervisors exist and crew-lending draws stay unchanged.
 */
export async function seedMechanicHomeGarages(prisma: PrismaClient) {
  const garages = await prisma.garage.findMany({
    where: { isActive: true, deletedAt: null },
    select: { id: true, name: true },
    orderBy: { name: 'asc' },
  });
  if (garages.length === 0) return;
  const garageId = new Map(garages.map((g) => [g.name, g.id]));

  let assigned = 0;
  for (const [email, garageName] of Object.entries(EXTRA_HOME_GARAGE)) {
    const id = garageId.get(garageName);
    if (!id) continue;
    const res = await prisma.mechanic.updateMany({
      where: { email, garageId: null },
      data: { garageId: id },
    });
    assigned += res.count;
  }

  // Fallback for any other active assignable mechanic still without a home garage
  const remaining = await prisma.mechanic.findMany({
    where: { isActive: true, assignable: true, garageId: null },
    select: { id: true },
    orderBy: [{ email: 'asc' }, { id: 'asc' }],
  });
  for (const [index, m] of remaining.entries()) {
    await prisma.mechanic.update({
      where: { id: m.id },
      data: { garageId: garages[index % garages.length].id },
    });
    assigned += 1;
  }

  if (assigned > 0) {
    console.log(
      `  Home garages set for ${assigned} active assignable mechanic(s).\n`,
    );
  }
}
