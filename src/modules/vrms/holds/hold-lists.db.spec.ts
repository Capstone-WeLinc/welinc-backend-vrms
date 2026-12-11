import { PrismaPg } from '@prisma/adapter-pg';
import {
  HoldDecision,
  HoldEndCause,
  PrismaClient,
  RepairStatus,
} from '@prisma/client';
import { buildAbility } from '../../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../../auth/permissions/catalog';
import type { PrismaService } from '../../../shared/prisma.service';
import { HoldListsService } from './hold-lists.service';

// Spec 0049, AC-18 and AC-23 against PostgreSQL: the holds to decide (an ended undecided hold in,
// a decided one, the caller's own and another garage's out) and the offered hold part lines

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('Hold lists against PostgreSQL (spec 0049)', () => {
  let db: PrismaClient;
  let lists: HoldListsService;
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  const hoursAgo = (h: number) => new Date(+now - h * 3_600_000);
  const CHIEF = '22222222-2222-4222-8222-222222222222';
  const MECH = '33333333-3333-4333-8333-333333333333';
  const garages: string[] = [];
  const vehicles: string[] = [];
  const tickets: string[] = [];
  const holds: Record<string, string> = {};
  let ability: ReturnType<typeof buildAbility>;

  beforeAll(async () => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    lists = new HoldListsService(db as unknown as PrismaService);
    const reason = await db.lookupValue.findFirstOrThrow({
      where: { list: 'hold_reason', code: 'parts' },
    });
    for (const name of ['A', 'B']) {
      garages.push(
        (await db.garage.create({ data: { name: `HL${name} ${tag}` } })).id,
      );
    }
    ability = buildAbility(
      CHIEF,
      new Set<PermissionKey>([
        'ticket.view',
        'ticket.view_all',
        'ticket.hold.approve',
      ]),
      [garages[0]],
    );

    // key, garage, status, hold: start, end, decision, placed by
    const cases: [
      string,
      number,
      RepairStatus,
      number,
      number | null,
      HoldDecision,
      string,
    ][] = [
      ['open', 0, RepairStatus.ON_HOLD, 30, null, HoldDecision.PENDING, MECH],
      [
        'ended',
        0,
        RepairStatus.FOR_VERIFICATION,
        50,
        20,
        HoldDecision.PENDING,
        MECH,
      ],
      [
        'decided',
        0,
        RepairStatus.ON_HOLD,
        40,
        null,
        HoldDecision.CONFIRMED,
        MECH,
      ],
      [
        'rejected',
        0,
        RepairStatus.FOR_VERIFICATION,
        45,
        35,
        HoldDecision.REJECTED,
        MECH,
      ],
      ['own', 0, RepairStatus.ON_HOLD, 60, null, HoldDecision.PENDING, CHIEF],
      [
        'elsewhere',
        1,
        RepairStatus.ON_HOLD,
        70,
        null,
        HoldDecision.PENDING,
        MECH,
      ],
    ];
    for (const [key, g, status, start, end, decision, by] of cases) {
      const v = await db.vehicle.create({
        data: {
          plateNumber: `L${tag}${key}`.slice(0, 20),
          make: 'Isuzu',
          model: 'Elf',
          garageId: garages[g],
        },
      });
      vehicles.push(v.id);
      const t = await db.repairTicket.create({
        data: {
          repairNumber: `REP-${tag}-${key}`,
          vehicleId: v.id,
          garageId: garages[g],
          repairStatus: status,
          odometer: 1000,
          statusChangedAt: hoursAgo(start),
        },
      });
      tickets.push(t.id);
      const h = await db.ticketHold.create({
        data: {
          repairTicketId: t.id,
          reasonId: reason.id,
          reasonName: reason.name,
          expectedAt: hoursAgo(start - 24),
          decision,
          requestedByUserId: by,
          requestedByName: by === CHIEF ? 'Carlo Chief' : 'Jun Mechanic',
          startedAt: hoursAgo(start),
          endedAt: end === null ? null : hoursAgo(end),
          endCause:
            end === null
              ? null
              : decision === HoldDecision.REJECTED
                ? HoldEndCause.REJECTED
                : HoldEndCause.RESUMED,
          parts: {
            create: [
              { name: 'Clutch kit', quantity: 1, supplier: 'Manila Parts' },
              { name: 'Bearing', quantity: 2 },
            ],
          },
        },
      });
      holds[key] = h.id;
    }
  });

  afterAll(async () => {
    if (!db) return;
    // Holds and their parts go with the ticket (cascade)
    await db.repairTicket.deleteMany({ where: { id: { in: tickets } } });
    await db.vehicle.deleteMany({ where: { id: { in: vehicles } } });
    await db.garage.deleteMany({ where: { id: { in: garages } } });
    await db.$disconnect();
  });

  it('lists undecided holds, open and ended, oldest first, never decided, own or out of garage', async () => {
    const out = await lists.toDecide(ability, undefined, now);
    const mine = out.filter((h) => Object.values(holds).includes(h.holdId));
    expect(mine.map((h) => h.holdId)).toEqual([holds.ended, holds.open]);
    const ended = mine[0];
    expect(ended).toMatchObject({
      reasonCode: 'parts',
      requestedByName: 'Jun Mechanic',
      endedAt: hoursAgo(20).toISOString(),
      late: true,
    });
    expect(ended.plate).toBe(`L${tag}ended`.slice(0, 20));
    expect(ended.parts.map((p) => [p.name, p.quantity, p.supplier])).toEqual([
      ['Bearing', 2, null],
      ['Clutch kit', 1, 'Manila Parts'],
    ]);
  });

  it('narrows to the picked garage; a garage the caller lacks gives nothing', async () => {
    const picked = await lists.toDecide(ability, garages[0], now);
    expect(picked.map((h) => h.holdId)).toEqual([holds.ended, holds.open]);
    await expect(lists.toDecide(ability, garages[1], now)).resolves.toEqual([]);
  });

  it('offers the lines of an ended hold, never those of a rejected or open one', async () => {
    const ended = await lists.partsToAdd(tickets[1], ability);
    expect(ended.map((p) => p.name)).toEqual(['Bearing', 'Clutch kit']);
    expect(ended.every((p) => p.holdId === holds.ended)).toBe(true);
    await expect(lists.partsToAdd(tickets[3], ability)).resolves.toEqual([]);
    await expect(lists.partsToAdd(tickets[0], ability)).resolves.toEqual([]);
  });
});
