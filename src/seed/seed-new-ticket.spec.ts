import type { PrismaClient } from '@prisma/client';
import {
  EXTRA_HOME_GARAGE,
  GARAGES_OF,
  seedMechanicHomeGarages,
} from '../../prisma/seeds/person-garages.seed';
import { ensureRecurringStory } from '../../prisma/seeds/slice2.seed';

// Spec 0048 (Build plan task 10): seed checks for mechanic home garages and recurring story.

describe('seedMechanicHomeGarages (spec 0048, task 10c)', () => {
  const garages = [
    { id: 'g-marikina', name: 'Marikina' },
    { id: 'g-pulilan', name: 'Pulilan' },
    { id: 'g-starosa', name: 'Sta. Rosa' },
  ];

  it('assigns realistic home garages to all 7 previously unhomed accounts, taking first GARAGES_OF for multi-garage accounts', async () => {
    const rows = [
      'vrms.supervisor@welinc.com',
      'vrms.supervisor2@welinc.com',
      'multi.chief@welinc.com',
      'multi.mixed@welinc.com',
      'multi.lead@welinc.com',
      'state.locked@welinc.com',
      'state.unverified@welinc.com',
    ].map((email, i) => ({
      id: `m-${i}`,
      email,
      isActive: true,
      assignable: true,
      garageId: null as string | null,
    }));

    const prisma = {
      garage: { findMany: jest.fn().mockResolvedValue(garages) },
      mechanic: {
        updateMany: jest.fn(
          ({
            where,
            data,
          }: {
            where: { email: string; garageId: null };
            data: { garageId: string };
          }) => {
            let count = 0;
            for (const r of rows) {
              if (r.email === where.email && r.garageId === null) {
                r.garageId = data.garageId;
                count += 1;
              }
            }
            return Promise.resolve({ count });
          },
        ),
        findMany: jest.fn(() =>
          Promise.resolve(
            rows.filter((r) => r.isActive && r.assignable && !r.garageId),
          ),
        ),
        update: jest.fn(
          ({
            where,
            data,
          }: {
            where: { id: string };
            data: { garageId: string };
          }) => {
            const row = rows.find((r) => r.id === where.id);
            if (row) row.garageId = data.garageId;
            return Promise.resolve(row);
          },
        ),
      },
    };

    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    await seedMechanicHomeGarages(prisma as unknown as PrismaClient);
    log.mockRestore();

    const byEmail = new Map(rows.map((r) => [r.email, r.garageId]));
    // Multi-garage accounts take the first garage they hold in spec 0046's person garages
    expect(EXTRA_HOME_GARAGE['vrms.supervisor@welinc.com']).toBe(
      GARAGES_OF['vrms.supervisor@welinc.com'][0],
    );
    expect(EXTRA_HOME_GARAGE['multi.chief@welinc.com']).toBe(
      GARAGES_OF['multi.chief@welinc.com'][0],
    );
    expect(byEmail.get('vrms.supervisor@welinc.com')).toBe('g-starosa');
    expect(byEmail.get('vrms.supervisor2@welinc.com')).toBe('g-pulilan');
    expect(byEmail.get('multi.chief@welinc.com')).toBe('g-marikina');
    expect(byEmail.get('multi.mixed@welinc.com')).toBe('g-starosa');
    expect(byEmail.get('multi.lead@welinc.com')).toBe('g-pulilan');
    expect(byEmail.get('state.locked@welinc.com')).toBe('g-marikina');
    expect(byEmail.get('state.unverified@welinc.com')).toBe('g-pulilan');
    expect(rows.every((r) => r.garageId !== null)).toBe(true);
  });
});

describe('ensureRecurringStory (spec 0048, task 10a)', () => {
  const now = Date.parse('2026-12-10T06:00:00.000Z');

  it('does nothing when a free linked truck already has 3 closed tickets in one category whose last has mechanics', async () => {
    const existing = [1, 2, 3].map((n) => ({
      id: `t-${n}`,
      repairNumber: `REP-${n}`,
      closedAt: new Date(now - (40 - n * 10) * 86_400_000),
      vehicleId: 'v-1',
      issues: [{ categoryId: 'cat-brakes' }],
      assignments: [{ mechanicId: 'm-1' }],
    }));
    const prisma = {
      repairTicket: {
        findMany: jest.fn().mockResolvedValue(existing),
        create: jest.fn(),
      },
      vehicle: { findMany: jest.fn() },
    };

    await ensureRecurringStory(prisma as unknown as PrismaClient, now);
    expect(prisma.vehicle.findMany).not.toHaveBeenCalled();
    expect(prisma.repairTicket.create).not.toHaveBeenCalled();
  });

  it('seeds 3 realistic closed Brakes tickets with an assigned mechanic when no free truck has a recurring issue', async () => {
    const createdTickets: { data: Record<string, unknown> }[] = [];
    const prisma = {
      repairTicket: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn((args: { data: Record<string, unknown> }) => {
          createdTickets.push(args);
          return Promise.resolve({ id: args.data.id });
        }),
      },
      vehicle: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'v-free',
            odometer: 85_000,
            garageId: 'g-marikina',
            garage: { id: 'g-marikina', name: 'Marikina' },
            repairTickets: [
              {
                odometer: 82_000,
                driverId: 'd-1',
                createdAt: new Date(now - 20 * 86_400_000),
              },
              {
                odometer: 80_000,
                driverId: 'd-1',
                createdAt: new Date(now - 90 * 86_400_000),
              },
            ],
          },
        ]),
      },
      issueCategory: {
        findFirst: jest.fn().mockResolvedValue({ id: 'cat-brakes' }),
      },
      mechanic: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'm-1',
          name: 'Tech One',
          authUserId: 'u-1',
        }),
      },
      knowledgeEntry: {
        findFirst: jest.fn().mockResolvedValue({ id: 'k-brakes', version: 1 }),
      },
    };

    await ensureRecurringStory(prisma as unknown as PrismaClient, now);
    expect(createdTickets).toHaveLength(3);
    // Odometers run in date order between the truck's own tickets (80,000 then 82,000)
    const readings = createdTickets.map((c) => c.data.odometer as number);
    expect(readings).toEqual([...readings].sort((x, y) => x - y));
    expect(readings[0]).toBeGreaterThanOrEqual(80_000);
    expect(readings[1]).toBeLessThanOrEqual(82_000); // 36 days ago, before the later ticket
    expect(readings[2]).toBeGreaterThanOrEqual(82_000);
    for (const call of createdTickets) {
      expect(call.data.repairStatus).toBe('CLOSED');
      expect(call.data.vehicleId).toBe('v-free');
      expect(
        (call.data.assignments as { create: { mechanicId: string }[] }).create,
      ).toEqual([expect.objectContaining({ mechanicId: 'm-1' })]);
    }
  });
});
