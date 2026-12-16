import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client } from 'pg';
import { seedParts } from '../../../../prisma/seeds/parts.seed';
import { UserRole } from '../../../auth/built-in-roles.testing';
import type { PrismaService } from '../../../shared/prisma.service';
import { LookupsService } from '../lookups/lookups.service';
import { partsFromHistory } from './parts-from-history';

// covers: spec 0051 AC-14 (linking when the list changes), AC-15 (the list from history) and
// AC-33, AC-34 (the demo seed's list, own spellings and repairs that needed a part again).
// Needs AI_JOBS_DB_URL (a throwaway database): it clears the part lines and the part list.

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;
const DAY = 86_400_000;

suite('The Parts list against PostgreSQL (spec 0051)', () => {
  // The seed test links part lines across the whole database, so the two Parts specs take turns
  const lock = new Client({ connectionString: url });
  let db: PrismaClient;
  let lookups: LookupsService;
  let garageId: string;
  const vehicles: string[] = [];
  const tickets: string[] = [];
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const admin = {
    sub: '00000000-0000-4000-8000-000000000002',
    email: 'admin@welinc.com',
    name: 'Admin',
    roles: [{ role: UserRole.ADMIN, system: 'VRMS' }],
    system: 'VRMS' as const,
  };

  const truck = async (model: string) => {
    const v = await db.vehicle.create({
      data: {
        plateNumber: `P${tag}${vehicles.length}`,
        make: 'Isuzu',
        model,
        garageId,
      },
    });
    vehicles.push(v.id);
    return v.id;
  };
  /** A closed repair: opened and closed this many days ago, with lines priced 100 each. */
  const closed = async (
    vehicleId: string,
    openedAgo: number,
    closedAgo: number,
    parts: string[],
  ) => {
    const now = Date.now();
    const t = await db.repairTicket.create({
      data: {
        repairNumber: `REP-${tag}-${tickets.length}`,
        vehicleId,
        garageId,
        repairStatus: 'CLOSED',
        odometer: 1000,
        createdAt: new Date(now - openedAgo * DAY),
        closedAt: new Date(now - closedAgo * DAY),
        statusChangedAt: new Date(now - closedAgo * DAY),
        partsCost: parts.length * 100,
        laborCost: 50,
        totalCost: parts.length * 100 + 50,
        repairParts: {
          create: parts.map((description) => ({
            description,
            unitCost: 100,
            quantity: 1,
            subtotal: 100,
          })),
        },
      },
    });
    tickets.push(t.id);
    return t.id;
  };
  const clear = async () => {
    await db.repairTicket.deleteMany({ where: { id: { in: tickets } } });
    tickets.length = 0;
    const list = { list: 'part' };
    await db.lookupValueChange.deleteMany({ where: { lookupValue: list } });
    await db.lookupValue.deleteMany({ where: list });
  };
  const linesOf = async (text: string) =>
    (await db.repairPart.findMany({ where: { description: text } })).map(
      (p) => p.partId,
    );

  beforeAll(async () => {
    await lock.connect();
    await lock.query('SELECT pg_advisory_lock(51)');
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    lookups = new LookupsService(db as unknown as PrismaService);
    garageId = (await db.garage.create({ data: { name: `Parts ${tag}` } })).id;
  }, 60_000);
  afterEach(clear);
  afterAll(async () => {
    await db.vehicle.deleteMany({ where: { id: { in: vehicles } } });
    await db.garage.delete({ where: { id: garageId } });
    await db.$disconnect();
    await lock.end();
  });

  it('AC-14: adding, renaming and bringing back a part links typed lines; linked lines never move', async () => {
    const v = await truck('Forward FRR');
    await closed(v, 10, 9, ['air filter ', 'AIR FILTER', 'cabin filter']);
    const part = await lookups.create('part', { name: 'Air filter' }, admin);
    expect(await linesOf('air filter ')).toEqual([part.id]);
    expect(await linesOf('AIR FILTER')).toEqual([part.id]);
    expect(await linesOf('cabin filter')).toEqual([null]);

    await lookups.update('part', part.id, { name: 'Cabin filter' }, admin);
    expect(await linesOf('cabin filter')).toEqual([part.id]);
    expect(await linesOf('AIR FILTER')).toEqual([part.id]);

    // Someone lists the old name again: its lines stay where they were linked
    await lookups.create('part', { name: 'Air filter' }, admin);
    expect(await linesOf('AIR FILTER')).toEqual([part.id]);
  });

  it('AC-15: a dry run changes nothing; applying twice creates each name once', async () => {
    const v = await truck('Elf');
    await closed(v, 30, 29, ['Fan belt', 'x'.repeat(120), 'Once only']);
    await closed(v, 20, 19, ['fan belt ', 'x'.repeat(120)]);
    await closed(v, 10, 9, ['Fan belt']);

    const dry = await partsFromHistory(db, false);
    expect(dry.found).toEqual([
      { key: 'fan belt', name: 'Fan belt', tickets: 3 },
      { key: 'x'.repeat(120), name: 'x'.repeat(120), tickets: 2 },
    ]);
    expect(dry.tooLong).toHaveLength(1);
    expect(await db.lookupValue.count({ where: { list: 'part' } })).toBe(0);

    const first = await partsFromHistory(db, true);
    expect(first.created.map((c) => c.name)).toEqual(['Fan belt']);
    expect(first.linked).toBe(3);
    const second = await partsFromHistory(db, true);
    expect(second).toMatchObject({ created: [], linked: 0 });
    const changes = await db.lookupValueChange.findMany({
      where: { lookupValue: { list: 'part' } },
    });
    expect(changes).toMatchObject([
      { action: 'CREATE', actorName: 'System', actorUserId: null },
    ]);
  });

  it('AC-33, AC-34: the seed links catalog names, types its own spellings and gives 3 repairs the same part again', async () => {
    const one = await truck('Giga');
    const two = await truck('Isuzu Giga');
    await closed(one, 70, 69, ['Alternator rebuild kit']);
    await closed(one, 60, 59, ['Battery terminal']);
    const later = await closed(one, 50, 49, ['Tail light bulb 24V']);
    await closed(two, 40, 39, ['Leaf spring center bolt']);
    await closed(two, 30, 29, ['Fuse 15A']);
    await closed(await truck('Dmax'), 5, 4, [
      'Front brake pad set',
      'Fuel filter',
      'Glow plug',
    ]);

    await seedParts(db);

    const again = await db.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT a.id::text AS id
      FROM repair_tickets a
      JOIN repair_parts pa ON pa.repair_ticket_id = a.id
      JOIN repair_tickets b ON b.vehicle_id = a.vehicle_id AND b.id <> a.id
        AND b.created_at > a.closed_at
        AND b.created_at <= a.closed_at + interval '30 days'
      JOIN repair_parts pb ON pb.repair_ticket_id = b.id
        AND pb.part_id = pa.part_id`;
    expect(again.length).toBeGreaterThanOrEqual(3);

    const typed = await db.repairPart.findMany({
      where: { partId: null, repairTicketId: { in: tickets } },
    });
    expect(typed.map((p) => p.description).sort()).toEqual([
      'Brake pads front (set)',
      'Fuel filter cartridge',
      'Glowplug',
    ]);
    // The later ticket's totals follow its lines
    const t = await db.repairTicket.findUniqueOrThrow({
      where: { id: later },
      include: { repairParts: true },
    });
    const sum = t.repairParts.reduce((n, p) => n + Number(p.subtotal), 0);
    expect(Number(t.partsCost)).toBe(sum);
    expect(Number(t.totalCost)).toBe(sum + 50);
  });
});
