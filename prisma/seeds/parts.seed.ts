import type { PrismaClient } from '@prisma/client';
import { PART_LIST } from '../../src/modules/vrms/lookups/lookup-lists';
import { lookupNameKey } from '../../src/modules/vrms/lookups/lookup-name';
import { linkUnlinkedParts } from '../../src/modules/vrms/parts/part-link';
import { ticketTotal } from '../../src/modules/vrms/ticket-total';
import { PROBLEMS } from './catalog';

// Spec 0051, AC-33 and AC-34: the Parts list and its links, laid over the tickets and holds the
// other seeds wrote. No draws, so nothing before it moves.
// - AC-34: 3 closed repairs on two trucks of one model whose truck got the same part again on a
//   ticket opened within the comeback window (30 days): the later ticket gets the part as a line.
// - AC-33: 3 lines typed with a spelling of their own ("Not in the parts list").
// - The list holds every part name in the catalog; then every line typed with a listed name links.

const WINDOW_DAYS = 30;
const NEEDED_AGAIN = 3;

/** AC-33: a listed name and the spelling a mechanic typed instead. */
const OWN_SPELLINGS: [string, string][] = [
  ['Front brake pad set', 'Brake pads front (set)'],
  ['Fuel filter', 'Fuel filter cartridge'],
  ['Glow plug', 'Glowplug'],
];

export function catalogPartNames(): string[] {
  const seen = new Map<string, string>();
  for (const problem of PROBLEMS) {
    for (const part of problem.parts) {
      const key = lookupNameKey(part.name);
      if (!seen.has(key)) seen.set(key, part.name.trim());
    }
  }
  return [...seen.values()];
}

type Pair = {
  earlierId: string;
  laterId: string;
  vehicleId: string;
  model: string;
};

/** AC-34: a closed itemized repair and a later itemized ticket on its truck within the window. */
async function windowPairs(prisma: PrismaClient): Promise<Pair[]> {
  return prisma.$queryRaw<Pair[]>`
    SELECT a.id::text AS "earlierId", b.id::text AS "laterId",
      a.vehicle_id::text AS "vehicleId",
      lower(CASE WHEN starts_with(lower(v.model), lower(v.make)) THEN v.model
        ELSE concat_ws(' ', v.make, v.model) END) AS "model"
    FROM repair_tickets a
    JOIN repair_tickets b ON b.vehicle_id = a.vehicle_id AND b.id <> a.id
      AND b.repair_status <> 'CANCELLED' AND b.is_lump_sum = FALSE
      AND b.created_at > a.closed_at
      AND b.created_at <= a.closed_at + make_interval(days => ${WINDOW_DAYS})
    JOIN vehicles v ON v.id = a.vehicle_id
    WHERE a.repair_status = 'CLOSED' AND a.is_lump_sum = FALSE
      AND EXISTS (SELECT 1 FROM repair_parts p WHERE p.repair_ticket_id = a.id)
      AND EXISTS (SELECT 1 FROM repair_parts p WHERE p.repair_ticket_id = b.id)
    ORDER BY a.closed_at DESC, a.id`;
}

/** Up to 3 pairs over two trucks of the model with the most trucks that have one. */
export function pickPairs(pairs: Pair[]): Pair[] {
  const trucksByModel = new Map<string, Map<string, Pair[]>>();
  for (const p of pairs) {
    const trucks = trucksByModel.get(p.model) ?? new Map<string, Pair[]>();
    const own = trucks.get(p.vehicleId) ?? [];
    // One later ticket per earlier repair
    if (!own.some((o) => o.earlierId === p.earlierId)) own.push(p);
    trucks.set(p.vehicleId, own);
    trucksByModel.set(p.model, trucks);
  }
  const best = [...trucksByModel.values()]
    .filter((t) => t.size >= 2)
    .sort((a, b) => b.size - a.size)[0];
  if (!best) return [];
  const [first, second] = [...best.values()].sort(
    (a, b) => b.length - a.length,
  );
  return [...first.slice(0, NEEDED_AGAIN - 1), second[0]].slice(
    0,
    NEEDED_AGAIN,
  );
}

async function addNeededAgain(prisma: PrismaClient): Promise<string[]> {
  const chosen = pickPairs(await windowPairs(prisma));
  for (const pair of chosen) {
    const [earlier, later] = await Promise.all([
      prisma.repairPart.findMany({
        where: { repairTicketId: pair.earlierId },
        orderBy: [{ subtotal: 'desc' }, { description: 'asc' }],
      }),
      prisma.repairTicket.findUniqueOrThrow({
        where: { id: pair.laterId },
        include: { repairParts: true },
      }),
    ]);
    const have = new Set(
      later.repairParts.map((p) => lookupNameKey(p.description)),
    );
    if (earlier.some((p) => have.has(lookupNameKey(p.description)))) {
      continue;
    }
    const part = earlier[0];
    const partsCost =
      later.repairParts.reduce((sum, p) => sum + Number(p.subtotal), 0) +
      Number(part.unitCost);
    await prisma.$transaction([
      prisma.repairPart.create({
        data: {
          repairTicketId: later.id,
          description: part.description,
          unitCost: part.unitCost,
          quantity: 1,
          subtotal: part.unitCost,
          createdAt: later.updatedAt,
        },
      }),
      prisma.repairTicket.update({
        where: { id: later.id },
        data: {
          partsCost,
          totalCost: ticketTotal(
            partsCost,
            later.laborCost,
            later.outsourcedCost,
          ),
          updatedAt: later.updatedAt,
        },
      }),
    ]);
  }
  return chosen.flatMap((p) => [p.earlierId, p.laterId]);
}

async function typeOwnSpellings(
  prisma: PrismaClient,
  keep: string[],
): Promise<number> {
  let typed = 0;
  for (const [listed, own] of OWN_SPELLINGS) {
    const line = await prisma.repairPart.findFirst({
      where: {
        description: listed,
        repairTicketId: { notIn: keep },
        repairTicket: { repairStatus: 'CLOSED', isLumpSum: false },
      },
      orderBy: [{ repairTicket: { closedAt: 'desc' } }, { id: 'asc' }],
      select: { id: true },
    });
    if (!line) continue;
    await prisma.repairPart.update({
      where: { id: line.id },
      data: { description: own },
    });
    typed++;
  }
  return typed;
}

export async function seedParts(prisma: PrismaClient) {
  console.log('Seeding the Parts list...');
  const pairTickets = await addNeededAgain(prisma);
  const typed = await typeOwnSpellings(prisma, pairTickets);

  const names = catalogPartNames();
  let linked = 0;
  for (const [i, name] of names.entries()) {
    const nameKey = lookupNameKey(name);
    const value = await prisma.lookupValue.upsert({
      where: { list_nameKey: { list: PART_LIST, nameKey } },
      create: {
        list: PART_LIST,
        name,
        nameKey,
        sortOrder: (i + 1) * 10,
      },
      update: { name, isActive: true },
      select: { id: true },
    });
    linked += await linkUnlinkedParts(prisma, { id: value.id, nameKey });
  }
  // A value someone added by hand on an earlier run stays; its lines link too
  const others = await prisma.lookupValue.findMany({
    where: {
      list: PART_LIST,
      isActive: true,
      nameKey: { notIn: names.map(lookupNameKey) },
    },
    select: { id: true, nameKey: true },
  });
  for (const v of others) linked += await linkUnlinkedParts(prisma, v);

  console.log(
    `  Parts: ${names.length} names, ${linked} lines linked, ${typed} typed their own way, ${pairTickets.length / 2} needed again\n`,
  );
}
