import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, RepairStatus } from '@prisma/client';
import { Client } from 'pg';
import {
  buildAbility,
  type AppAbility,
} from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import { FakeSettings } from '../../settings/settings.fake';
import type { PrismaService } from '../../shared/prisma.service';
import { AnalyticsNumbersService } from './analytics-numbers.service';

// covers: spec 0051 AC-16, AC-23 to AC-29 against PostgreSQL. Needs AI_JOBS_DB_URL (a throwaway
// database). Every read is limited to this spec's own garages, so other rows don't count.

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('Parts replaced (spec 0051, DB)', () => {
  // The seed test links part lines across the whole database, so the two Parts specs take turns
  const lock = new Client({ connectionString: url });
  let db: PrismaClient;
  let analytics: AnalyticsNumbersService;
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const me = '51515151-2222-4333-8444-515151515151';
  const now = new Date('2026-12-16T06:00:00.000Z');
  const at = (day: string) => new Date(`${day}T04:00:00.000Z`);
  const garages: string[] = [];
  const vehicles: string[] = [];
  const tickets: string[] = [];
  let partId: string;

  const viewer = (garageIds: string[]): AppAbility =>
    buildAbility(
      me,
      new Set<PermissionKey>([
        'analytics.view',
        'ticket.view',
        'ticket.view_all',
      ]),
      garageIds,
    );
  type Line = string | { text: string; qty: number } | { link: string };
  const ticket = async (over: {
    truck: number;
    opened: string;
    closed?: string;
    garage?: number;
    status?: RepairStatus;
    lump?: number;
    parts?: Line[];
  }) => {
    const t = await db.repairTicket.create({
      data: {
        repairNumber: `PR-${tag}-${tickets.length}`,
        vehicleId: vehicles[over.truck],
        garageId: garages[over.garage ?? 0],
        odometer: 1000,
        createdAt: at(over.opened),
        repairStatus: over.status ?? (over.closed ? 'CLOSED' : 'IN_PROGRESS'),
        closedAt: over.closed ? at(over.closed) : null,
        isLumpSum: over.lump != null,
        partsCost: over.lump ?? 100,
        repairParts: {
          create: (over.parts ?? []).map((line) => {
            const quantity =
              typeof line === 'object' && 'qty' in line ? line.qty : 1;
            return {
              description:
                typeof line === 'string'
                  ? line
                  : 'text' in line
                    ? line.text
                    : line.link,
              partId:
                typeof line === 'object' && 'link' in line ? partId : null,
              unitCost: 10,
              quantity,
              subtotal: 10 * quantity,
            };
          }),
        },
      },
    });
    tickets.push(t.id);
    return t.id;
  };
  const read = (
    garageIds: string[],
    query: Record<string, string> = { from: '2026-11-01', to: '2026-12-15' },
  ) => analytics.number('replaced', query, viewer(garageIds), me, now);

  beforeAll(async () => {
    await lock.connect();
    await lock.query('SELECT pg_advisory_lock(51)');
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    analytics = new AnalyticsNumbersService(
      db as unknown as PrismaService,
      new FakeSettings(),
    );
    for (const name of ['A', 'B']) {
      garages.push(
        (await db.garage.create({ data: { name: `PR${name} ${tag}` } })).id,
      );
    }
    const trucks = [
      ['Isuzu', 'Parts Test'],
      ['Isuzu', 'Isuzu Parts Test'],
      ['Hino', '300'],
    ];
    for (const [i, [make, model]] of trucks.entries()) {
      const v = await db.vehicle.create({
        data: {
          plateNumber: `PR${i}${tag}`,
          make,
          model,
          garageId: garages[0],
        },
      });
      vehicles.push(v.id);
    }
    partId = (
      await db.lookupValue.create({
        data: {
          list: 'part',
          name: `Air filter ${tag}`,
          nameKey: `air filter ${tag.toLowerCase()}`,
        },
      })
    ).id;

    // Clutch disc on A, needed again: the later ticket typed it in another case
    await ticket({
      truck: 0,
      opened: '2026-11-28',
      closed: '2026-12-01',
      parts: ['Clutch disc', { text: 'Clutch disc', qty: 2 }, { link: 'AF' }],
    });
    await ticket({
      truck: 0,
      opened: '2026-12-10',
      parts: ['clutch disc '],
    });
    // Not again: past the window, cancelled, and another truck
    await ticket({
      truck: 1,
      opened: '2026-11-01',
      closed: '2026-11-02',
      parts: ['Clutch disc', { link: 'Typed before the rename' }],
    });
    await ticket({
      truck: 1,
      opened: '2026-12-05',
      parts: ['Clutch disc'],
    });
    await ticket({
      truck: 1,
      opened: '2026-11-10',
      status: 'CANCELLED',
      parts: ['Clutch disc'],
    });
    await ticket({ truck: 2, opened: '2026-11-20', parts: ['Clutch disc'] });
    // A lump sum, and another garage's repair
    await ticket({
      truck: 2,
      opened: '2026-11-21',
      closed: '2026-11-22',
      lump: 900,
    });
    await ticket({
      truck: 2,
      garage: 1,
      opened: '2026-11-23',
      closed: '2026-11-24',
      parts: ['Horn relay'],
    });

    // An 8 day hold that waited for it, ended; and an open one for a part nobody used twice
    const reason = await db.lookupValue.findFirstOrThrow({
      where: { list: 'hold_reason', code: 'parts' },
    });
    await db.ticketHold.create({
      data: {
        repairTicketId: tickets[0],
        reasonId: reason.id,
        reasonName: reason.name,
        expectedAt: at('2026-11-20'),
        requestedByUserId: me,
        requestedByName: 'M',
        startedAt: at('2026-11-12'),
        endedAt: at('2026-11-20'),
        parts: {
          create: [
            { name: 'CLUTCH disc' },
            { name: 'Clutch disc' },
            { name: 'Horn' },
          ],
        },
      },
    });
  }, 60_000);

  afterAll(async () => {
    await db.repairTicket.deleteMany({ where: { id: { in: tickets } } });
    await db.lookupValue.delete({ where: { id: partId } });
    await db.vehicle.deleteMany({ where: { id: { in: vehicles } } });
    await db.garage.deleteMany({ where: { id: { in: garages } } });
    await db.$disconnect();
    await lock.end();
  });

  it('counts units of itemized lines on closed repairs, per garage and per model (AC-23, AC-24, AC-28)', async () => {
    const d = await read(garages);
    // 1 + 2 clutch discs and 1 filter, then 1 and 1, then the other garage's relay
    expect(d).toMatchObject({ value: 7, sample: 3, lumpSumRepairs: 1 });
    expect(d.series.reduce((n, p) => n + (p.value ?? 0), 0)).toBe(7);
    expect(d.garages.map((g) => [g.value, g.sample])).toEqual([
      [6, 2],
      [1, 1],
    ]);
    expect(d.models).toEqual([
      {
        key: 'isuzu parts test',
        label: 'Isuzu Parts Test',
        trucks: 2,
        value: 6,
        sample: 2,
        count: 0,
      },
      {
        key: 'hino 300',
        label: 'Hino 300',
        trucks: 1,
        value: 1,
        sample: 1,
        count: 0,
      },
    ]);
    const list = await analytics.numbers(
      { from: '2026-11-01', to: '2026-12-15' },
      viewer(garages),
      me,
      now,
    );
    expect(list.numbers.find((n) => n.key === 'replaced')).toMatchObject({
      value: 7,
      sample: 3,
    });
  });

  it('groups by list value or typed text and says which repairs needed the part again (AC-16, AC-25, AC-26)', async () => {
    const d = await read([garages[0]]);
    expect(d.topParts).toEqual([
      {
        key: 't:clutch disc',
        name: 'Clutch disc',
        listed: false,
        units: 4,
        repairs: 2,
        neededAgain: 1,
        neededAgainShare: null, // 2 repairs, under analytics.min_repairs
      },
      {
        key: `p:${partId}`,
        name: `Air filter ${tag}`,
        listed: true,
        units: 2,
        repairs: 2,
        neededAgain: 0,
        neededAgainShare: null,
      },
    ]);
  });

  it('keeps on hand what 2 or more repairs used, whatever the dates above, with its holds (AC-27)', async () => {
    const d = await read([garages[0]], {
      from: '2026-01-01',
      to: '2026-01-31',
    });
    expect(d.value).toBe(0);
    // First closed repair 44 days before: 4 units over 44 days, 2 over 44 days
    expect(d.keepOnHand).toEqual([
      {
        key: 't:clutch disc',
        name: 'Clutch disc',
        listed: false,
        units: 4,
        repairs: 2,
        perMonth: 3,
        models: ['Isuzu Parts Test'],
        holds: 1,
        heldDays: 8,
      },
      {
        key: `p:${partId}`,
        name: `Air filter ${tag}`,
        listed: true,
        units: 2,
        repairs: 2,
        perMonth: 2,
        models: ['Isuzu Parts Test'],
        holds: 0,
        heldDays: 0,
      },
    ]);
    expect(d.keepOnHandLumpSumRepairs).toBe(1);
  });

  it('follows the Truck model filter, its units, lists, Keep on hand and hold waits (AC-18, AC-23, AC-27)', async () => {
    const dates = { from: '2026-11-01', to: '2026-12-15' };
    const isuzu = await read(garages, { ...dates, model: 'isuzu parts test' });
    expect(isuzu).toMatchObject({ value: 6, sample: 2, lumpSumRepairs: 0 });
    expect(isuzu.models?.map((m) => m.key)).toEqual(['isuzu parts test']);
    expect(isuzu.keepOnHand?.[0]).toMatchObject({ holds: 1, heldDays: 8 });

    const hino = await read(garages, { ...dates, model: 'hino 300' });
    expect(hino).toMatchObject({ value: 1, sample: 1, lumpSumRepairs: 1 });
    // One lump sum and one relay: nothing used twice
    expect(hino.keepOnHand).toEqual([]);
  });

  it('counts a hold only when its truck is of the picked model (AC-27)', async () => {
    // Two repairs of the Hino with the part the Isuzu's hold waited for
    const own: string[] = [];
    for (const day of ['2026-12-02', '2026-12-04']) {
      own.push(
        await ticket({
          truck: 2,
          opened: day,
          closed: day,
          parts: ['Clutch disc'],
        }),
      );
    }
    const hino = await read([garages[0]], { model: 'hino 300' });
    expect(hino.keepOnHand).toMatchObject([
      { name: 'Clutch disc', units: 2, holds: 0, heldDays: 0 },
    ]);
    await db.repairTicket.deleteMany({ where: { id: { in: own } } });
  });

  it('a viewer of one garage sees only its parts (AC-29)', async () => {
    const d = await read([garages[1]]);
    expect(d).toMatchObject({ value: 1, keepOnHand: [], lumpSumRepairs: 0 });
    expect(d.topParts?.map((p) => p.name)).toEqual(['Horn relay']);
  });
});
