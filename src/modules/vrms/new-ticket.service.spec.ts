import 'reflect-metadata';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { buildAbility } from '../../auth/permissions/ability.factory';
import { FakeSettings } from '../../settings/settings.fake';
import type { PrismaService } from '../../shared/prisma.service';
import { FakeEmbeddings } from '../ai/embedding.fake';
import type { BmsTrip } from '../integrations/bms/bms-schedule.client';
import type { UpcomingTripsService } from '../integrations/bms/upcoming-trips.service';
import { FakeFleet } from '../integrations/fleet/vmms-fleet.fake';
import { fakeNotifications } from '../notifications/notifications.fake';
import type { CreateRepairDto } from './dto/create-repair.dto';
import {
  NewTicketAssigneesQueryDto,
  NewTicketTripsQueryDto,
} from './dto/new-ticket.dto';
import { MAX_ISSUE_HOURS } from './due-dates';
import {
  NewTicketService,
  runBounded,
  summarizeTruckTrips,
  TRIPS_CACHE_TTL_MS,
  TRIPS_CONCURRENCY,
  TRIPS_FAILURE_CACHE_TTL_MS,
} from './new-ticket.service';
import { RepairsService } from './repairs.service';

// Spec 0048: unit tests for NewTicketService, DTO validation, trip summarization/caching,
// and create's dueAt / mechanic permission & garage checks.

jest.mock('../integrations/vmms-repair-events', () => ({
  queueVmmsRepairEvent: jest.fn().mockResolvedValue({ skipped: 'NOT_LINKED' }),
}));

jest.mock('../integrations/bms/bms-repair-updates', () => ({
  CHANGE_REASON: { opened: 'Repair opened' },
  queueBmsRepairUpdate: jest.fn().mockResolvedValue({ skipped: 'NOT_LINKED' }),
}));

jest.mock('../knowledge/repeat-matcher', () => ({
  matchTicketRepeats: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../knowledge/knowledge-offers', () => ({
  recordOffers: jest.fn().mockResolvedValue(undefined),
  offersOnLink: jest.fn().mockResolvedValue(undefined),
}));

const G1 = '00000000-0000-4000-8000-0000000000a1';
const G2 = '00000000-0000-4000-8000-0000000000a2';
const V1 = '00000000-0000-4000-8000-0000000000b1';
const C1 = '00000000-0000-4000-8000-0000000000c1';
const C2 = '00000000-0000-4000-8000-0000000000c2';

describe('NewTicket query DTOs', () => {
  it('requires a valid UUID garageId for trips and assignees', async () => {
    const badTrips = await validate(
      plainToInstance(NewTicketTripsQueryDto, {}),
    );
    expect(badTrips.length).toBeGreaterThan(0);

    const goodTrips = await validate(
      plainToInstance(NewTicketTripsQueryDto, { garageId: G1 }),
    );
    expect(goodTrips).toHaveLength(0);

    const badAssignees = await validate(
      plainToInstance(NewTicketAssigneesQueryDto, { garageId: 'not-a-uuid' }),
    );
    expect(badAssignees.length).toBeGreaterThan(0);
  });

  it('accepts categoryIds as single, array, or comma-separated and deduplicates', async () => {
    const comma = plainToInstance(NewTicketAssigneesQueryDto, {
      garageId: G1,
      vehicleId: V1,
      categoryIds: `${C1}, ${C2}, ${C1}`,
    });
    expect(await validate(comma)).toHaveLength(0);
    expect(comma.categoryIds).toEqual([C1, C2]);

    const arr = plainToInstance(NewTicketAssigneesQueryDto, {
      garageId: G1,
      categoryIds: [C2, C1],
    });
    expect(await validate(arr)).toHaveLength(0);
    expect(arr.categoryIds).toEqual([C2, C1]);
  });
});

describe('summarizeTruckTrips (AC-2)', () => {
  // 2026-12-10 10:00 Asia/Manila (02:00 UTC)
  const now = new Date('2026-12-10T02:00:00.000Z');
  const trip = (overrides: Partial<BmsTrip>): BmsTrip => ({
    bookingNumber: 'BK-1',
    jobOrderNumber: 'JO-1',
    serviceDate: '2026-12-11',
    dispatchTime: '08:00',
    status: 'CONFIRMED',
    ...overrides,
  });

  it('drops cancelled and completed bookings and counts next 7 days', () => {
    const out = summarizeTruckTrips(
      V1,
      {
        available: true,
        items: [
          trip({ bookingNumber: 'BK-CANCEL', status: 'CANCELLED' }),
          trip({ bookingNumber: 'BK-CANCEL2', status: 'canceled' }),
          trip({ bookingNumber: 'BK-DONE', status: 'COMPLETED' }),
          trip({
            bookingNumber: 'BK-PAST',
            serviceDate: '2026-12-10',
            dispatchTime: '09:00',
          }),
          trip({
            bookingNumber: 'BK-FAR',
            serviceDate: '2026-12-20',
            dispatchTime: '08:00',
          }),
          trip({
            bookingNumber: 'BK-LATER',
            serviceDate: '2026-12-13',
            dispatchTime: '14:00',
          }),
          trip({
            bookingNumber: 'BK-SOON',
            serviceDate: '2026-12-11',
            dispatchTime: '06:30',
          }),
        ],
      },
      now,
    );
    expect(out).toEqual({
      vehicleId: V1,
      available: true,
      next: {
        bookingNumber: 'BK-SOON',
        jobOrderNumber: 'JO-1',
        serviceDate: '2026-12-11',
        dispatchTime: '06:30',
        status: 'CONFIRMED',
      },
      countThisWeek: 2,
    });
  });

  it('treats null dispatchTime on today as upcoming (00:00 Manila)', () => {
    const out = summarizeTruckTrips(
      V1,
      {
        available: true,
        items: [
          trip({
            bookingNumber: 'BK-TODAY',
            serviceDate: '2026-12-10',
            dispatchTime: null,
          }),
        ],
      },
      now,
    );
    expect(out.next?.bookingNumber).toBe('BK-TODAY');
    expect(out.countThisWeek).toBe(1);
  });

  it('answers available false with null next and zero count when BMS fails', () => {
    expect(summarizeTruckTrips(V1, { available: false }, now)).toEqual({
      vehicleId: V1,
      available: false,
      next: null,
      countThisWeek: 0,
    });
  });
});

describe('NewTicketService', () => {
  const setup = (over?: {
    prisma?: Record<string, unknown>;
    settings?: Record<string, number | boolean | string>;
    forVehicle?: jest.Mock;
  }) => {
    const prisma = {
      vehicle: { findMany: jest.fn().mockResolvedValue([]) },
      repairTicket: {
        groupBy: jest.fn().mockResolvedValue([]),
        findMany: jest.fn().mockResolvedValue([]),
      },
      mechanic: { findMany: jest.fn().mockResolvedValue([]) },
      timeEntry: { findMany: jest.fn().mockResolvedValue([]) },
      ticketAssignment: { findMany: jest.fn().mockResolvedValue([]) },
      $queryRaw: jest.fn().mockResolvedValue([]),
      ...over?.prisma,
    };
    const upcomingTrips = {
      forVehicle:
        over?.forVehicle ??
        jest.fn().mockResolvedValue({ available: true, items: [] }),
    };
    const service = new NewTicketService(
      prisma as unknown as PrismaService,
      new FakeSettings(over?.settings),
      upcomingTrips as unknown as UpcomingTripsService,
    );
    return { prisma, upcomingTrips, service };
  };

  describe('options', () => {
    it('returns priorityHours, maxIssueHours, shiftEnd and permission flags', () => {
      const { service } = setup({
        settings: {
          'tickets.due_hours_critical': 6,
          'timelog.shift_end': 1080,
        },
      });
      const full = buildAbility(
        'u1',
        new Set(['ticket.create', 'ticket.due_date.edit', 'ticket.assign']),
      );
      expect(service.options(full)).toEqual({
        priorityHours: { CRITICAL: 6, HIGH: 24, MEDIUM: 72, LOW: 168 },
        maxIssueHours: MAX_ISSUE_HOURS,
        shiftEnd: 1080,
        canSetDueDate: true,
        canAssign: true,
      });

      const createOnly = buildAbility('u2', new Set(['ticket.create']));
      expect(service.options(createOnly)).toMatchObject({
        canSetDueDate: false,
        canAssign: false,
      });
    });
  });

  describe('trucks garage scope (Security model, AC-1, AC-26)', () => {
    const truckRows = [
      {
        id: 'v-marikina',
        plateNumber: 'MAR-100',
        make: 'Isuzu',
        model: 'NQR',
        garage: { id: G1, name: 'Marikina' },
      },
      {
        id: 'v-starosa',
        plateNumber: 'STA-200',
        make: 'Hino',
        model: '300',
        garage: { id: G2, name: 'Sta. Rosa' },
      },
      {
        id: 'v-nogarage',
        plateNumber: 'UNG-300',
        make: 'Fuso',
        model: 'Canter',
        garage: null,
      },
    ];

    function setupTrucks() {
      return setup({
        prisma: {
          vehicle: {
            findMany: jest
              .fn()
              .mockResolvedValueOnce(truckRows)
              .mockResolvedValueOnce([
                { id: 'v-marikina', odometer: 10000 },
                { id: 'v-starosa', odometer: 20000 },
                { id: 'v-nogarage', odometer: 30000 },
              ]),
          },
          repairTicket: {
            groupBy: jest.fn().mockResolvedValue([
              { vehicleId: 'v-marikina', _max: { odometer: 14500 } },
              { vehicleId: 'v-starosa', _max: { odometer: 25000 } },
            ]),
            findMany: jest.fn().mockResolvedValue([
              {
                id: 't-m',
                vehicleId: 'v-marikina',
                repairNumber: 'REP-M1',
                repairStatus: 'IN_PROGRESS',
              },
              {
                id: 't-s',
                vehicleId: 'v-starosa',
                repairNumber: 'REP-S1',
                repairStatus: 'OPEN',
              },
            ]),
          },
        },
      });
    }

    it('shows lastOdometer and openTicket for all garages to an unlimited caller', async () => {
      const { service } = setupTrucks();
      const admin = buildAbility('u-admin', new Set(['ticket.create']), null);
      const out = await service.trucks(admin);
      expect(out).toEqual([
        {
          id: 'v-marikina',
          plateNumber: 'MAR-100',
          make: 'Isuzu',
          model: 'NQR',
          homeGarage: { id: G1, name: 'Marikina' },
          lastOdometer: 14500,
          openTicket: {
            id: 't-m',
            repairNumber: 'REP-M1',
            repairStatus: 'IN_PROGRESS',
          },
        },
        {
          id: 'v-starosa',
          plateNumber: 'STA-200',
          make: 'Hino',
          model: '300',
          homeGarage: { id: G2, name: 'Sta. Rosa' },
          lastOdometer: 25000,
          openTicket: {
            id: 't-s',
            repairNumber: 'REP-S1',
            repairStatus: 'OPEN',
          },
        },
        {
          id: 'v-nogarage',
          plateNumber: 'UNG-300',
          make: 'Fuso',
          model: 'Canter',
          homeGarage: null,
          lastOdometer: 30000,
          openTicket: null,
        },
      ]);
    });

    it('nulls lastOdometer and openTicket for trucks outside a limited caller garages', async () => {
      const { service, prisma } = setupTrucks();
      const chiefMarikina = buildAbility(
        'u-chief',
        new Set(['ticket.create', 'ticket.view_all']),
        [G1],
      );
      const out = await service.trucks(chiefMarikina);
      expect(out).toEqual([
        {
          id: 'v-marikina',
          plateNumber: 'MAR-100',
          make: 'Isuzu',
          model: 'NQR',
          homeGarage: { id: G1, name: 'Marikina' },
          lastOdometer: 14500,
          openTicket: {
            id: 't-m',
            repairNumber: 'REP-M1',
            repairStatus: 'IN_PROGRESS',
          },
        },
        {
          id: 'v-starosa',
          plateNumber: 'STA-200',
          make: 'Hino',
          model: '300',
          homeGarage: { id: G2, name: 'Sta. Rosa' },
          lastOdometer: null,
          openTicket: null,
        },
        {
          id: 'v-nogarage',
          plateNumber: 'UNG-300',
          make: 'Fuso',
          model: 'Canter',
          homeGarage: null,
          lastOdometer: null,
          openTicket: null,
        },
      ]);
      // Only queries odometer/open tickets for in-scope vehicles
      expect(
        (prisma.repairTicket as { groupBy: jest.Mock }).groupBy,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            vehicleId: { in: ['v-marikina'] },
          }) as unknown,
        }),
      );
    });
  });

  describe('trips batching, cache and garage scope (AC-2, AC-26)', () => {
    it('caps concurrent forVehicle calls at 4 and preserves order', async () => {
      const ids = Array.from({ length: 10 }, (_, i) => ({ id: `v${i}` }));
      let inFlight = 0;
      let peak = 0;
      const forVehicle = jest.fn(async (id: string) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 10));
        inFlight -= 1;
        return {
          available: true as const,
          items: [
            {
              bookingNumber: `BK-${id}`,
              jobOrderNumber: null,
              serviceDate: '2026-12-12',
              dispatchTime: '08:00',
              status: 'CONFIRMED',
            },
          ],
        };
      });
      const { service } = setup({
        prisma: { vehicle: { findMany: jest.fn().mockResolvedValue(ids) } },
        forVehicle,
      });
      const admin = buildAbility('u1', new Set(['ticket.create']));
      const now = new Date('2026-12-10T02:00:00.000Z');

      const result = await service.trips(G1, admin, now);
      expect(peak).toBeLessThanOrEqual(TRIPS_CONCURRENCY);
      expect(peak).toBe(TRIPS_CONCURRENCY);
      expect(result.map((r) => r.vehicleId)).toEqual(ids.map((v) => v.id));
      expect(result[0].next?.bookingNumber).toBe('BK-v0');
    });

    it('caches successful reads for 5 minutes and failed reads for 60 seconds (fake timers)', async () => {
      jest.useFakeTimers();
      try {
        jest.setSystemTime(new Date('2026-12-10T02:00:00.000Z'));
        const forVehicle = jest
          .fn()
          .mockResolvedValueOnce({
            available: true,
            items: [
              {
                bookingNumber: 'BK-1',
                jobOrderNumber: null,
                serviceDate: '2026-12-12',
                dispatchTime: '08:00',
                status: 'CONFIRMED',
              },
            ],
          })
          .mockResolvedValueOnce({ available: false })
          .mockResolvedValueOnce({ available: true, items: [] })
          .mockResolvedValueOnce({
            available: true,
            items: [
              {
                bookingNumber: 'BK-2',
                jobOrderNumber: null,
                serviceDate: '2026-12-13',
                dispatchTime: '09:00',
                status: 'CONFIRMED',
              },
            ],
          });
        const { service } = setup({
          prisma: {
            vehicle: {
              findMany: jest
                .fn()
                .mockResolvedValue([{ id: 'v1' }, { id: 'v2' }]),
            },
          },
          forVehicle,
        });
        const admin = buildAbility('u1', new Set(['ticket.create']));

        // t = 0: v1 succeeds (5 min TTL), v2 fails (60 s TTL)
        const first = await service.trips(G1, admin);
        expect(first[0].available).toBe(true);
        expect(first[1].available).toBe(false);
        expect(forVehicle).toHaveBeenCalledTimes(2);

        // t = 30s: both hit cache (failure cached for 60s, success cached for 5m)
        jest.advanceTimersByTime(30_000);
        const withinFailTtl = await service.trips(G1, admin);
        expect(forVehicle).toHaveBeenCalledTimes(2);
        expect(withinFailTtl[0].next?.bookingNumber).toBe('BK-1');
        expect(withinFailTtl[1].available).toBe(false);

        // t = 61s: v2 failure TTL expired -> retries; v1 still cached
        jest.advanceTimersByTime(TRIPS_FAILURE_CACHE_TTL_MS - 30_000 + 1_000);
        const afterFailTtl = await service.trips(G1, admin);
        expect(forVehicle).toHaveBeenCalledTimes(3);
        expect(afterFailTtl[0].next?.bookingNumber).toBe('BK-1');
        expect(afterFailTtl[1].available).toBe(true);

        // t = 5m + 1s: v1 success TTL expired -> retries; v2 (refreshed at 61s) still cached
        jest.advanceTimersByTime(
          TRIPS_CACHE_TTL_MS - (TRIPS_FAILURE_CACHE_TTL_MS + 1_000) + 1_000,
        );
        const afterSuccessTtl = await service.trips(G1, admin);
        expect(forVehicle).toHaveBeenCalledTimes(4);
        expect(afterSuccessTtl[0].next?.bookingNumber).toBe('BK-2');
      } finally {
        jest.useRealTimers();
      }
    });

    it('answers 403 OTHER_GARAGE for a limited caller asking another garage (AC-26)', async () => {
      const { service, prisma } = setup();
      const chiefMarikina = buildAbility(
        'u-chief',
        new Set(['ticket.create', 'ticket.view_all']),
        [G1],
      );
      await expect(service.trips(G2, chiefMarikina)).rejects.toMatchObject({
        status: 403,
        response: { code: 'OTHER_GARAGE' },
      });
      expect(prisma.vehicle.findMany).not.toHaveBeenCalled();
    });
  });

  describe('assignees sorting and garage scope (AC-15, AC-16, AC-26)', () => {
    it('lists only the garage by default, and adds name or email matches from other garages with a search', async () => {
      const admin = buildAbility('u1', new Set(['ticket.assign']));
      const plain = setup({
        prisma: { mechanic: { findMany: jest.fn().mockResolvedValue([]) } },
      });
      await plain.service.assignees({ garageId: G1 }, admin);
      expect(plain.prisma.mechanic.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { isActive: true, assignable: true, garageId: G1 },
        }),
      );

      const found = setup({
        prisma: {
          mechanic: {
            findMany: jest.fn().mockResolvedValue([
              {
                id: 'm-far',
                name: 'Juan Far',
                email: null,
                garage: { id: G2, name: 'Pulilan' },
              },
            ]),
          },
        },
      });
      const out = await found.service.assignees(
        { garageId: G1, search: 'juan' },
        admin,
      );
      expect(found.prisma.mechanic.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            isActive: true,
            assignable: true,
            OR: [
              { garageId: G1 },
              { name: { contains: 'juan', mode: 'insensitive' } },
              { email: { contains: 'juan', mode: 'insensitive' } },
            ],
          },
        }),
      );
      expect(out[0].homeGarage).toEqual({ id: G2, name: 'Pulilan' });
    });

    it('answers 403 OTHER_GARAGE for a limited Chief asking another garage', async () => {
      const { service, prisma } = setup();
      const chiefMarikina = buildAbility(
        'u-chief',
        new Set(['ticket.assign', 'ticket.view_all']),
        [G1],
      );
      await expect(
        service.assignees({ garageId: G2 }, chiefMarikina),
      ).rejects.toMatchObject({
        status: 403,
        response: { code: 'OTHER_GARAGE' },
      });
      expect(prisma.mechanic.findMany).not.toHaveBeenCalled();
    });

    it('sorts available first, then fixes90 sum desc, then openJobs asc, then name asc', async () => {
      const now = new Date('2026-12-10T06:00:00.000Z');
      const { service } = setup({
        prisma: {
          mechanic: {
            findMany: jest.fn().mockResolvedValue([
              { id: 'm-busy', name: 'Alpha Busy' },
              { id: 'm-few-fixes', name: 'Beta Few' },
              { id: 'm-top-many-open', name: 'Gamma Open' },
              { id: 'm-top-few-open-z', name: 'Zeta Best' },
              { id: 'm-top-few-open-a', name: 'Aaron Best' },
            ]),
          },
          timeEntry: {
            findMany: jest.fn().mockResolvedValue([
              {
                mechanicId: 'm-busy',
                repairTicket: {
                  repairNumber: 'REP-1',
                  dueAt: new Date('2026-12-10T09:00:00.000Z'),
                  vehicle: { plateNumber: 'ABC-1' },
                },
              },
            ]),
          },
          ticketAssignment: {
            findMany: jest.fn().mockResolvedValue([
              {
                mechanicId: 'm-top-many-open',
                repairTicket: {
                  repairNumber: 'REP-2',
                  dueAt: new Date('2026-12-11T00:00:00.000Z'),
                  createdAt: now,
                  vehicle: { plateNumber: 'DEF-2' },
                  issues: [
                    {
                      description: '[Brakes] Wear: noise',
                      knowledgeEntry: null,
                    },
                  ],
                },
              },
              {
                mechanicId: 'm-top-many-open',
                repairTicket: {
                  repairNumber: 'REP-3',
                  dueAt: new Date('2026-12-10T08:00:00.000Z'),
                  createdAt: now,
                  vehicle: { plateNumber: 'GHI-3' },
                  issues: [
                    {
                      description: '[Brakes] Wear: pad',
                      knowledgeEntry: { name: 'Brake pad swap' },
                    },
                  ],
                },
              },
            ]),
          },
          $queryRaw: jest
            .fn()
            .mockResolvedValueOnce([
              { mechanicId: 'm-busy', categoryId: C1, count: 10 },
              { mechanicId: 'm-few-fixes', categoryId: C1, count: 1 },
              { mechanicId: 'm-top-many-open', categoryId: C1, count: 4 },
              { mechanicId: 'm-top-few-open-z', categoryId: C1, count: 4 },
              { mechanicId: 'm-top-few-open-a', categoryId: C1, count: 4 },
            ])
            .mockResolvedValueOnce([]),
        },
      });

      const admin = buildAbility('u1', new Set(['ticket.assign']));
      const out = await service.assignees(
        { garageId: G1, categoryIds: [C1] },
        admin,
        now,
      );
      expect(out.map((m) => m.id)).toEqual([
        'm-top-few-open-a',
        'm-top-few-open-z',
        'm-top-many-open',
        'm-few-fixes',
        'm-busy',
      ]);
      // openJobs sorted soonest dueAt first
      const gamma = out.find((m) => m.id === 'm-top-many-open')!;
      expect(gamma.openJobs.map((j) => j.repairNumber)).toEqual([
        'REP-3',
        'REP-2',
      ]);
      expect(gamma.openJobs[0].work).toBe('Brake pad swap');
      expect(gamma.openJobs[1].work).toBe('Wear');
    });
  });
});

describe('runBounded', () => {
  it('handles empty list cleanly', async () => {
    await expect(
      runBounded([], 4, (x: number) => Promise.resolve(x)),
    ).resolves.toEqual([]);
  });
});

describe('RepairsService.create spec 0048 rules (AC-23, AC-24, AC-25)', () => {
  const user = {
    sub: '00000000-0000-4000-8000-0000000000f1',
    email: 'admin@welinc.test',
    name: 'Admin User',
    roles: [{ role: 'ADMIN', system: 'VRMS' }],
    system: 'VRMS',
  } as never;

  const baseDto = (
    overrides: Partial<CreateRepairDto> = {},
  ): CreateRepairDto => ({
    vehiclePlate: 'ABC 123',
    garageLocation: 'Marikina',
    driverId: '00000000-0000-4000-8000-0000000000d1',
    accountType: 'ONLINE',
    odometerReading: 1000,
    priority: 'MEDIUM',
    issues: [{ categoryId: C1, rootCause: 'Wear', description: 'grinding' }],
    ...overrides,
  });

  function setupCreate(over?: {
    mechanicsFound?: { id: string; name: string }[];
  }) {
    const ticketRow = {
      id: 't1',
      repairNumber: 'REP-20261210-0001',
      dueAt: null,
      dueAtSource: null,
      repairStatus: 'OPEN',
      issues: [{ id: 'i1' }],
    };
    const prisma = {
      vehicle: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: V1, vmmsVehicleId: 'vmms-v1' }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ odometer: 500 }),
      },
      garage: {
        findFirst: jest.fn().mockResolvedValue({ id: G1, name: 'Marikina' }),
      },
      issueCategory: {
        findMany: jest.fn().mockResolvedValue([{ id: C1, name: 'Brakes' }]),
      },
      knowledgeEntry: { findMany: jest.fn().mockResolvedValue([]) },
      driver: {
        findFirst: jest.fn().mockResolvedValue({ id: 'd1' }),
      },
      mechanic: {
        findMany: jest.fn().mockResolvedValue(over?.mechanicsFound ?? []),
      },
      retirementRequest: { findFirst: jest.fn().mockResolvedValue(null) },
      repairTicket: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { odometer: 900 } }),
        create: jest.fn().mockResolvedValue(ticketRow),
        update: jest.fn().mockResolvedValue(ticketRow),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          dueAt: null,
          dueAtSource: 'MANUAL',
          lastActivityAt: new Date(),
        }),
      },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $queryRaw: jest.fn().mockResolvedValue([{ id: V1 }]),
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) =>
      fn(prisma),
    );
    const service = new RepairsService(
      prisma as unknown as PrismaService,
      new FakeSettings(),
      new FakeEmbeddings().asService(),
      new FakeFleet().asClient(),
      fakeNotifications(),
    );
    (service as unknown as { present: jest.Mock }).present = jest
      .fn()
      .mockResolvedValue({ id: 't1' });
    return { prisma, service };
  }

  it('treats dueAt null as absent and uses the automatic rule without ticket.due_date.edit', async () => {
    const { service, prisma } = setupCreate();
    // Relative to now so the automatic due date stays in the future
    const createdAt = new Date(Date.now() - 3_600_000);
    prisma.repairTicket.findUniqueOrThrow
      .mockResolvedValueOnce({
        id: 't1',
        priority: 'MEDIUM',
        createdAt,
        dueAt: null,
        dueAtSource: null,
        repairStatus: 'OPEN',
        issues: [
          {
            id: 'i1',
            description: '[Brakes] Wear: grinding',
            knowledgeEntryId: null,
            category: { name: 'Brakes', fixHours: 6 },
            knowledgeEntry: null,
          },
        ],
      })
      .mockResolvedValueOnce({
        dueAt: new Date(createdAt.getTime() + 72 * 3_600_000),
        dueAtSource: 'PRIORITY',
        lastActivityAt: new Date(),
      });
    const noDueEdit = buildAbility('u1', new Set(['ticket.create']));
    await expect(
      service.create(
        baseDto({ dueAt: null as unknown as string }),
        user,
        noDueEdit,
      ),
    ).resolves.toMatchObject({ id: 't1' });
    expect(prisma.repairTicket.update).toHaveBeenCalledWith({
      where: { id: 't1' },
      data: {
        dueAt: new Date(createdAt.getTime() + 72 * 3_600_000),
        dueAtSource: 'PRIORITY',
      },
    });
  });

  it('rejects dueAt without ticket.due_date.edit with 403 (AC-23)', async () => {
    const { service, prisma } = setupCreate();
    const noDueEdit = buildAbility('u1', new Set(['ticket.create']));
    const tomorrow = new Date(Date.now() + 24 * 3_600_000).toISOString();
    await expect(
      service.create(baseDto({ dueAt: tomorrow }), user, noDueEdit),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects past dueAt with 400 DUE_DATE_OUT_OF_RANGE (AC-23)', async () => {
    const { service, prisma } = setupCreate();
    const withDueEdit = buildAbility(
      'u1',
      new Set(['ticket.create', 'ticket.due_date.edit']),
    );
    const past = new Date(Date.now() - 60_000).toISOString();
    await expect(
      service.create(baseDto({ dueAt: past }), user, withDueEdit),
    ).rejects.toMatchObject({
      status: 400,
      response: { code: 'DUE_DATE_OUT_OF_RANGE' },
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('saves custom dueAt (>90 days allowed) as MANUAL with TICKET_EDITED audit row and note null (AC-23, AC-25)', async () => {
    const { service, prisma } = setupCreate();
    const withDueEdit = buildAbility(
      'u1',
      new Set(['ticket.create', 'ticket.due_date.edit']),
    );
    const farDue = new Date(Date.now() + 120 * 24 * 3_600_000).toISOString();
    await service.create(baseDto({ dueAt: farDue }), user, withDueEdit);

    expect(prisma.repairTicket.update).toHaveBeenCalledWith({
      where: { id: 't1' },
      data: { dueAt: new Date(farDue), dueAtSource: 'MANUAL' },
    });
    const [auditCall] = prisma.auditLog.create.mock.calls[0] as [
      {
        data: {
          repairTicketId: string;
          action: string;
          changes: unknown;
          note: string | null;
        };
      },
    ];
    expect(auditCall.data).toMatchObject({
      repairTicketId: 't1',
      action: 'TICKET_EDITED',
      changes: [{ field: 'dueAt', before: null, after: farDue }],
      note: null,
    });
  });

  it('rejects non-empty mechanics without ticket.assign with 403 (AC-24)', async () => {
    const { service, prisma } = setupCreate();
    const createOnly = buildAbility('u1', new Set(['ticket.create']));
    await expect(
      service.create(
        baseDto({
          mechanics: [{ id: '00000000-0000-4000-8000-0000000000e1' }],
        }),
        user,
        createOnly,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects unknown or non-assignable mechanics with 400 MECHANIC_NOT_ASSIGNABLE (AC-24)', async () => {
    const { service, prisma } = setupCreate({ mechanicsFound: [] });
    const withAssign = buildAbility(
      'u1',
      new Set(['ticket.create', 'ticket.assign']),
    );
    const mechId = '00000000-0000-4000-8000-0000000000e1';
    const run = service.create(
      baseDto({ mechanics: [{ id: mechId }] }),
      user,
      withAssign,
    );
    await expect(run).rejects.toBeInstanceOf(BadRequestException);
    await expect(run).rejects.toMatchObject({
      response: { code: 'MECHANIC_NOT_ASSIGNABLE' },
    });
    expect(prisma.mechanic.findMany).toHaveBeenCalledWith({
      where: {
        id: { in: [mechId] },
        isActive: true,
        assignable: true,
      },
      select: { id: true, name: true },
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
