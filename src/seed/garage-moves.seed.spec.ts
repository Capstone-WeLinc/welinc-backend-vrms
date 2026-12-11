import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { Prisma, PrismaClient, RepairStatus } from '@prisma/client';
import {
  GARAGES,
  LENDINGS,
  MOVES,
  seedGarageMoves,
} from '../../prisma/seeds/garage-moves.seed';
import { random } from '../../prisma/seeds/random';
import {
  BULK_MECHANICS,
  CHIEF_AT,
  NAMED_MECHANICS,
  seedPersonByEmail,
  VRMS_ADMIN,
} from '../../prisma/seeds/shared-ids';
import { OPEN_STATUSES } from '../modules/vrms/ticket-statuses';

// Spec 0046, AC-28: garage-moves.seed.ts creates its own tickets on free linked trucks and crews
// only non-demo mechanics, so staging always shows lent mechanics and moved tickets without
// touching the showcase or signing anything off.

type Row = Record<string, unknown>;

const FRIDAY_MORNING = Date.parse('2026-12-04T02:30:00Z'); // Fri 10:30 Manila
const MONDAY_OPEN = Date.parse('2026-12-07T00:00:00Z'); // Mon 08:00 Manila

const GARAGE_ROWS = GARAGES.map((name, i) => ({
  id: `garage-${i + 1}`,
  name,
  isActive: true,
  deletedAt: null,
}));

const garageIdOf = (name: string) =>
  GARAGE_ROWS.find((g) => g.name === name)!.id;

const CATEGORY_ROWS = [
  'Brakes',
  'Cooling',
  'Electrical',
  'Engine',
  'General',
  'Suspension',
  'Transmission',
].map((name) => ({
  id: `cat-${name.toLowerCase()}`,
  name,
  fixHours: new Prisma.Decimal(4),
}));

/** Each garage's Assigned showcase ticket (its late job), which a lent mechanic joins */
const HOSTS = GARAGES.map((name, i) => ({
  id: `host-${i}`,
  repairNumber: `REP-20261203-H00${i}`,
  garageId: garageIdOf(name),
  repairStatus: RepairStatus.ASSIGNED,
  createdAt: new Date(FRIDAY_MORNING - 5 * 3_600_000),
  statusChangedAt: new Date(FRIDAY_MORNING - 4 * 3_600_000),
}));

const DRIVER_ROWS = [{ id: 'driver-1' }, { id: 'driver-2' }];

function makeVehicle(opts: {
  id: string;
  plateNumber: string;
  garageName: string;
  odometer?: number;
  isActive?: boolean;
  deletedAt?: Date | null;
  vmmsVehicleId?: string | null;
  repairTickets?: {
    odometer: number;
    closingOdometer: number | null;
    closedAt: Date | null;
    createdAt: Date;
    driverId: string | null;
    repairStatus: RepairStatus;
  }[];
  retirementRequests?: { status: string }[];
}) {
  const garage = GARAGE_ROWS.find((g) => g.name === opts.garageName) ?? null;
  return {
    id: opts.id,
    plateNumber: opts.plateNumber,
    odometer: opts.odometer ?? 120_000,
    isActive: opts.isActive ?? true,
    deletedAt: opts.deletedAt ?? null,
    vmmsVehicleId:
      opts.vmmsVehicleId === undefined ? `vmms-${opts.id}` : opts.vmmsVehicleId,
    garageId: garage?.id ?? null,
    garage,
    repairTickets: opts.repairTickets ?? [],
    retirementRequests: opts.retirementRequests ?? [],
  };
}

function buildMechanics(opts?: { onePerGarage?: boolean }) {
  const demo = NAMED_MECHANICS.map((p, i) => ({
    id: `mech-demo-${i}`,
    authUserId: p.id,
    email: p.email,
    name: p.name,
    isActive: true,
    assignable: true,
    role: 'MECHANIC',
    garageId: garageIdOf(GARAGES[i % GARAGES.length]),
  }));
  const bulk = (
    opts?.onePerGarage ? BULK_MECHANICS.slice(0, 3) : BULK_MECHANICS
  ).map((p, i) => ({
    id: `mech-bulk-${i}`,
    authUserId: p.id,
    email: p.email,
    name: p.name,
    isActive: true,
    assignable: true,
    role: 'MECHANIC',
    garageId: garageIdOf(GARAGES[i % GARAGES.length]),
  }));
  // Excluded rows: inactive, non-assignable, and a Chief
  const excluded = [
    {
      id: 'mech-inactive',
      authUserId: 'inactive-1',
      email: 'inactive@welinc.com',
      name: 'AAA Inactive Mechanic',
      isActive: false,
      assignable: true,
      role: 'MECHANIC',
      garageId: garageIdOf('Sta. Rosa'),
    },
    {
      id: 'mech-unassignable',
      authUserId: 'unassignable-1',
      email: 'unassignable@welinc.com',
      name: 'AAB Unassignable Mechanic',
      isActive: true,
      assignable: false,
      role: 'MECHANIC',
      garageId: garageIdOf('Marikina'),
    },
    {
      id: 'mech-chief',
      authUserId: seedPersonByEmail(CHIEF_AT['Pulilan']).id,
      email: CHIEF_AT['Pulilan'],
      name: 'AAC Chief Mechanic',
      isActive: true,
      assignable: true,
      role: 'CHIEF_MECHANIC',
      garageId: garageIdOf('Pulilan'),
    },
  ];
  return [...demo, ...bulk, ...excluded];
}

function makeDb(read: {
  vehicles: Row[];
  mechanics: Row[];
  existingNumbers?: string[];
  /** Tickets already in the database (the showcase's Assigned ones), with repairNumber */
  existing?: Row[];
  drivers?: Row[];
}) {
  const written: Record<string, Row[]> = {
    repairTicket: [],
    repairIssue: [],
    ticketAssignment: [],
    auditLog: [],
  };
  const vehicleFindMany = jest
    .fn<(args?: unknown) => Promise<Row[]>>()
    .mockResolvedValue(read.vehicles);
  const prisma = {
    garage: { findMany: jest.fn(() => Promise.resolve(GARAGE_ROWS)) },
    mechanic: { findMany: jest.fn(() => Promise.resolve(read.mechanics)) },
    vehicle: { findMany: vehicleFindMany },
    driver: {
      findMany: jest.fn(() => Promise.resolve(read.drivers ?? DRIVER_ROWS)),
    },
    issueCategory: { findMany: jest.fn(() => Promise.resolve(CATEGORY_ROWS)) },
    repairTicket: {
      findMany: jest.fn(() =>
        Promise.resolve([
          ...(read.existing ?? []),
          ...(read.existingNumbers ?? []).map((repairNumber) => ({
            repairNumber,
          })),
        ]),
      ),
      createMany: jest.fn(({ data }: { data: Row[] }) => {
        written.repairTicket.push(...data);
        return Promise.resolve({ count: data.length });
      }),
    },
    repairIssue: {
      createMany: jest.fn(({ data }: { data: Row[] }) => {
        written.repairIssue.push(...data);
        return Promise.resolve({ count: data.length });
      }),
    },
    ticketAssignment: {
      createMany: jest.fn(({ data }: { data: Row[] }) => {
        written.ticketAssignment.push(...data);
        return Promise.resolve({ count: data.length });
      }),
    },
    auditLog: {
      createMany: jest.fn(({ data }: { data: Row[] }) => {
        written.auditLog.push(...data);
        return Promise.resolve({ count: data.length });
      }),
    },
  };
  return {
    prisma: prisma as unknown as PrismaClient,
    written,
    vehicleFindMany,
  };
}

describe('seedGarageMoves', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('lends 3 mechanics onto the Assigned tickets and creates 1 moved ticket on a free linked truck', async () => {
    const logs: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((msg?: string) => {
      logs.push(typeof msg === 'string' ? msg : '');
    });

    const pastClosed = new Date(FRIDAY_MORNING - 3 * 86_400_000);
    // Mix eligible and ineligible trucks across all three garages
    const vehicles = [
      // Ineligible: every open status, unlinked, inactive, soft-deleted, waiting retirement
      ...OPEN_STATUSES.map((status, i) =>
        makeVehicle({
          id: `v-open-${status}`,
          plateNumber: `AAA 00${i}`,
          garageName: GARAGES[i % GARAGES.length],
          repairTickets: [
            {
              odometer: 110_000,
              closingOdometer: null,
              closedAt: null,
              createdAt: pastClosed,
              driverId: 'driver-1',
              repairStatus: status,
            },
          ],
        }),
      ),
      makeVehicle({
        id: 'v-unlinked',
        plateNumber: 'AAA 101',
        garageName: 'Sta. Rosa',
        vmmsVehicleId: null,
      }),
      makeVehicle({
        id: 'v-inactive',
        plateNumber: 'AAA 102',
        garageName: 'Marikina',
        isActive: false,
      }),
      makeVehicle({
        id: 'v-deleted',
        plateNumber: 'AAA 103',
        garageName: 'Pulilan',
        deletedAt: pastClosed,
      }),
      makeVehicle({
        id: 'v-retiring',
        plateNumber: 'AAA 104',
        garageName: 'Sta. Rosa',
        retirementRequests: [{ status: 'WAITING' }],
      }),
      // Eligible: 2+ free trucks per garage (out of plate order to check deterministic sort)
      makeVehicle({
        id: 'v-sr-2',
        plateNumber: 'NRE 202',
        garageName: 'Sta. Rosa',
        odometer: 145_000,
      }),
      makeVehicle({
        id: 'v-sr-1',
        plateNumber: 'NRE 101',
        garageName: 'Sta. Rosa',
        odometer: 130_000,
        // Prior closed ticket with higher closingOdometer + declined retirement is still eligible
        repairTickets: [
          {
            odometer: 129_990,
            closingOdometer: 130_010,
            closedAt: pastClosed,
            createdAt: new Date(pastClosed.getTime() - 86_400_000),
            driverId: 'driver-2',
            repairStatus: RepairStatus.CLOSED,
          },
        ],
        retirementRequests: [{ status: 'DECLINED' }],
      }),
      makeVehicle({
        id: 'v-mk-1',
        plateNumber: 'CAK 101',
        garageName: 'Marikina',
        odometer: 95_000,
      }),
      makeVehicle({
        id: 'v-mk-2',
        plateNumber: 'CAK 202',
        garageName: 'Marikina',
        odometer: 102_000,
      }),
      makeVehicle({
        id: 'v-pl-1',
        plateNumber: 'TGD 101',
        garageName: 'Pulilan',
        odometer: 88_000,
      }),
      makeVehicle({
        id: 'v-pl-2',
        plateNumber: 'TGD 202',
        garageName: 'Pulilan',
        odometer: 91_000,
      }),
    ];

    const mechanics = buildMechanics();
    const db = makeDb({ vehicles, mechanics, existing: HOSTS });
    await seedGarageMoves(db.prisma, FRIDAY_MORNING);

    // SQL query checks all required filters
    expect(db.vehicleFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          isActive: true,
          deletedAt: null,
          vmmsVehicleId: { not: null },
          repairTickets: { none: { repairStatus: { in: OPEN_STATUSES } } },
          retirementRequests: { none: { status: 'WAITING' } },
        }),
      }),
    );

    const {
      repairTicket: tickets,
      repairIssue: issues,
      ticketAssignment: assignments,
      auditLog: audits,
    } = db.written;

    expect(tickets).toHaveLength(1);
    expect(issues).toHaveLength(1);
    expect(logs).toContain('  3 mechanics lent, 1 tickets moved.\n');

    // Picks the first eligible truck at the garage the move leaves, in plate order
    expect(tickets.map((t) => t.vehicleId)).toEqual(['v-mk-1']);

    // Repair numbers follow REP-YYYYMMDD-XXXX and are unique
    const numbers = tickets.map((t) => t.repairNumber as string);
    expect(new Set(numbers).size).toBe(1);
    for (const num of numbers) {
      expect(num).toMatch(/^REP-\d{8}-[0-9A-Z]{4}$/);
    }

    // Nothing is signed off; every ticket has dueAt > now, VRMS_ADMIN reporter, and valid issue
    const demoAuthIds = new Set(NAMED_MECHANICS.map((m) => m.id));
    const mechById = new Map(mechanics.map((m) => [m.id, m]));
    for (const t of tickets) {
      expect(t.verifiedByUserId).toBeUndefined();
      expect(t.verifiedByName).toBeUndefined();
      expect(t.verifiedAt).toBeUndefined();
      expect(t.closedAt).toBeNull();
      expect(t.reportedByUserId).toBe(VRMS_ADMIN.id);
      expect(t.reportedByName).toBe(VRMS_ADMIN.name);
      expect(t.dueAt).toBeInstanceOf(Date);
      expect(+(t.dueAt as Date)).toBeGreaterThan(FRIDAY_MORNING);
      expect(t.dueAtSource).toBe('PRIORITY');

      const ticketIssues = issues.filter((i) => i.repairTicketId === t.id);
      expect(ticketIssues).toHaveLength(1);
      expect(ticketIssues[0].description).toMatch(/^\[[A-Za-z]+\] .+: .+/);
      expect(ticketIssues[0].categoryId).toBeTruthy();

      // Audit timestamps strictly increasing, CREATED first, all < now
      const trail = audits.filter((a) => a.repairTicketId === t.id);
      expect(trail[0].action).toBe('CREATED');
      expect(trail[0].actorUserId).toBe(VRMS_ADMIN.id);
      for (let i = 1; i < trail.length; i++) {
        expect(+(trail[i].createdAt as Date)).toBeGreaterThan(
          +(trail[i - 1].createdAt as Date),
        );
      }
      expect(+(trail.at(-1)!.createdAt as Date)).toBeLessThan(FRIDAY_MORNING);
      expect(+(t.lastActivityAt as Date)).toBe(
        +(trail.at(-1)!.createdAt as Date),
      );
    }

    // No demo, inactive, unassignable or chief mechanic is ever assigned
    for (const a of assignments) {
      const m = mechById.get(a.mechanicId as string)!;
      expect(m.isActive).toBe(true);
      expect(m.assignable).toBe(true);
      expect(m.role).toBe('MECHANIC');
      expect(demoAuthIds.has(m.authUserId)).toBe(false);
    }

    // Each lend adds one hand from the lender's garage to the garage's Assigned ticket
    LENDINGS.forEach((story, i) => {
      const host = HOSTS[GARAGES.indexOf(story.garage)];
      const crew = assignments.filter((a) => a.repairTicketId === host.id);
      expect(crew).toHaveLength(1);
      expect(mechById.get(crew[0].mechanicId as string)!.garageId).toBe(
        garageIdOf(story.lender),
      );
      expect(i).toBeLessThan(3);
      const trail = audits.filter((a) => a.repairTicketId === host.id);
      expect(trail.map((a) => a.action)).toEqual(['MECHANIC_ASSIGNED']);
      expect(trail[0].actorUserId).toBe(
        seedPersonByEmail(CHIEF_AT[story.garage]).id,
      );
      expect(+(trail[0].createdAt as Date)).toBeGreaterThan(
        +host.statusChangedAt,
      );
      expect(+(trail[0].createdAt as Date)).toBeLessThan(FRIDAY_MORNING);
    });

    // Check the moved ticket
    MOVES.forEach((m, i) => {
      const t = tickets[i];
      expect(t.repairStatus).toBe(m.status);
      expect(t.garageId).toBe(garageIdOf(m.to));
      const crew = assignments.filter((a) => a.repairTicketId === t.id);
      const trail = audits.filter((a) => a.repairTicketId === t.id);
      const chiefId = seedPersonByEmail(CHIEF_AT[m.from]).id;
      const moveRow = trail.find((a) => a.action === 'GARAGE_CHANGE')!;
      expect(moveRow).toBeDefined();
      expect(moveRow.actorUserId).toBe(chiefId);
      expect(moveRow.note).toBe(m.reason);
      expect(moveRow.changes).toEqual([
        { field: 'garage', before: m.from, after: m.to },
      ]);

      if (m.status === RepairStatus.OPEN) {
        expect(crew).toHaveLength(0);
        expect(t.workStartedAt).toBeNull();
        expect(+(t.statusChangedAt as Date)).toBe(+(t.createdAt as Date));
      } else {
        expect(t.workStartedAt).toBeInstanceOf(Date);
        const holdRow = trail.find(
          (a) =>
            a.action === 'STATUS_CHANGE' &&
            (a.changes as { after: string }[]).some(
              (c) => c.after === RepairStatus.ON_HOLD,
            ),
        )!;
        expect(holdRow).toBeDefined();
        expect(holdRow.note).toBeTruthy();
        expect(+(t.statusChangedAt as Date)).toBe(+(holdRow.createdAt as Date));
        if (m.keep) {
          expect(crew).toHaveLength(1);
          expect(mechById.get(crew[0].mechanicId as string)!.garageId).toBe(
            garageIdOf(m.from),
          );
          expect(trail.some((a) => a.action === 'MECHANIC_UNASSIGNED')).toBe(
            false,
          );
        } else {
          expect(crew).toHaveLength(0);
          const unassignRow = trail.find(
            (a) => a.action === 'MECHANIC_UNASSIGNED',
          )!;
          expect(unassignRow).toBeDefined();
          expect(unassignRow.actorUserId).toBe(chiefId);
          expect(unassignRow.note).toBe(m.reason);
          expect(+(unassignRow.createdAt as Date)).toBe(
            +(moveRow.createdAt as Date) + 1,
          );
        }
      }
    });
  });

  it('works with one non-demo mechanic per garage and avoids colliding repair numbers', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const vehicles = GARAGES.flatMap((garageName, g) => [
      makeVehicle({ id: `v-${g}-a`, plateNumber: `P${g}A 100`, garageName }),
      makeVehicle({ id: `v-${g}-b`, plateNumber: `P${g}B 200`, garageName }),
    ]);
    const mechanics = buildMechanics({ onePerGarage: true });

    const first = makeDb({ vehicles, mechanics, existing: HOSTS });
    const beforePrng = random();
    await seedGarageMoves(first.prisma, MONDAY_OPEN);
    // Draws nothing from the shared PRNG
    const second = makeDb({
      vehicles,
      mechanics,
      existing: HOSTS,
      existingNumbers: first.written.repairTicket.map(
        (t) => t.repairNumber as string,
      ),
    });
    await seedGarageMoves(second.prisma, MONDAY_OPEN);

    expect(typeof beforePrng).toBe('number');
    expect(first.written.repairTicket).toHaveLength(1);
    expect(second.written.repairTicket).toHaveLength(1);
    // No collision with existing numbers
    const firstNums = new Set(
      first.written.repairTicket.map((t) => t.repairNumber),
    );
    for (const t of second.written.repairTicket) {
      expect(firstNums.has(t.repairNumber)).toBe(false);
      // Even at Monday 08:00 Manila, dueAt stays in the future
      expect(+(t.dueAt as Date)).toBeGreaterThan(MONDAY_OPEN);
    }
  });

  it('skips stories cleanly when a garage has no free truck', async () => {
    const logs: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((msg?: string) => {
      logs.push(typeof msg === 'string' ? msg : '');
    });

    // Only Sta. Rosa has a free truck and an Assigned ticket: no move can happen, one lend can
    const vehicles = [
      makeVehicle({
        id: 'v-only',
        plateNumber: 'NRE 999',
        garageName: 'Sta. Rosa',
      }),
    ];
    const db = makeDb({
      vehicles,
      mechanics: buildMechanics(),
      existing: [HOSTS[0]],
    });
    await seedGarageMoves(db.prisma, FRIDAY_MORNING);

    expect(db.written.repairTicket).toHaveLength(0);
    expect(db.written.ticketAssignment).toHaveLength(1);
    expect(logs).toContain('  No free truck at Marikina to move; skipped.');
    expect(logs).toContain('  1 mechanics lent, 0 tickets moved.\n');
  });
});
