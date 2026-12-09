import { PrismaClient } from '@prisma/client';
import { CHIEF_AT, MANIFEST_PEOPLE } from './shared-ids';

// Spec 0046, AC-28: the garages each limited person handles. Each garage's Chief has that one
// garage, a parts clerk sits at each garage, one supervisor covers two garages and the other
// one, and of the people with two systems one Chief has two garages (the picker), one has one and
// one has none (the "No garage" line). Admins hold garages.all and need no rows.

const GARAGES_OF: Record<string, string[]> = {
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
