import {
  buildAbility,
  type AppAbility,
} from '../../../auth/permissions/ability.factory';
import { defaultAbility } from '../../../auth/permissions/permissions.fake';
import { UserRole } from '../../../auth/built-in-roles.testing';
import { FakeSettings } from '../../../settings/settings.fake';
import { NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../shared/prisma.service';
import { ConfigService } from './config.service';

// Spec 0016, AC-11 and AC-14: the vehicle summary and the mechanic open counts. The counts, email
// and account id go only to callers with ticket.assign or team.manage.

describe('ConfigService.listAvailableMechanics', () => {
  const rowsIn = [
    {
      id: 'm1',
      name: 'Ana',
      authUserId: 'u1',
      email: 'a@x.com',
      assignments: [
        { repairTicket: { repairStatus: 'ASSIGNED' } },
        { repairTicket: { repairStatus: 'IN_PROGRESS' } },
      ],
    },
    {
      id: 'm2',
      name: 'Ben',
      authUserId: 'u2',
      email: 'b@x.com',
      assignments: [],
    },
  ];
  const list = (ability: AppAbility) =>
    new ConfigService(
      {
        mechanic: { findMany: jest.fn().mockResolvedValue(rowsIn) },
      } as unknown as PrismaService,
      new FakeSettings(),
    ).listAvailableMechanics(ability);
  const as = (role: UserRole) =>
    defaultAbility({ sub: 'me', roles: [{ role, system: 'VRMS' }] });

  it('counts open assignments and flags a mechanic with one In Progress', async () => {
    const rows = await list(as(UserRole.CHIEF_MECHANIC));
    expect(rows[0]).toMatchObject({
      openCount: 2,
      busy: true,
      isAvailable: false,
    });
    expect(rows[1]).toMatchObject({
      openCount: 0,
      busy: false,
      isAvailable: true,
    });
  });

  it('gives a chief and an admin the load, email and account id (ticket.assign)', async () => {
    for (const role of [UserRole.CHIEF_MECHANIC, UserRole.ADMIN]) {
      expect((await list(as(role)))[0]).toEqual({
        id: 'm1',
        name: 'Ana',
        isAvailable: false,
        openCount: 2,
        busy: true,
        email: 'a@x.com',
        authUserId: 'u1',
      });
    }
  });

  it('gives a mechanic only who is free or on a job, the rest null', async () => {
    const rows = await list(as(UserRole.MECHANIC));
    expect(rows).toEqual([
      {
        id: 'm1',
        name: 'Ana',
        isAvailable: false,
        openCount: null,
        busy: true,
        email: null,
        authUserId: null,
      },
      {
        id: 'm2',
        name: 'Ben',
        isAvailable: true,
        openCount: null,
        busy: false,
        email: null,
        authUserId: null,
      },
    ]);
  });

  it('gives a custom role with team.manage only the full row (the Users page)', async () => {
    const rows = await list(
      buildAbility('me', new Set(['config.read', 'team.manage'])),
    );
    expect(rows[1]).toMatchObject({
      openCount: 0,
      email: 'b@x.com',
      authUserId: 'u2',
    });
    const plain = await list(buildAbility('me', new Set(['config.read'])));
    expect(plain[1]).toMatchObject({
      openCount: null,
      email: null,
      authUserId: null,
    });
  });
});

describe('ConfigService.vehicleSummary', () => {
  const vehicle = {
    id: 'v1',
    plateNumber: 'ABC1234',
    make: 'Isuzu',
    model: 'ELF',
    status: 'AVAILABLE',
    odometer: 5120,
    vehicleType: { id: 't1', name: '6 wheeler' },
  };
  function setup(
    over: {
      vehicle?: unknown;
      driver?: unknown;
      openTicket?: unknown;
      waiting?: boolean;
      closed?: unknown[];
      recent?: unknown[];
      common?: unknown[];
      knowledgeOn?: boolean;
    } = {},
  ) {
    const prisma = {
      vehicle: {
        findFirst: jest
          .fn()
          .mockResolvedValue('vehicle' in over ? over.vehicle : vehicle),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ odometer: 100 }),
      },
      repairTicket: {
        aggregate: jest
          .fn()
          .mockResolvedValueOnce({ _max: { odometer: 5000 } })
          .mockResolvedValueOnce({
            _max: { closedAt: new Date('2026-10-01') },
          }),
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(
            over.driver
              ? {
                  driver: over.driver,
                  createdAt: new Date('2026-11-02T01:00:00Z'),
                  repairNumber: 'REP-1',
                }
              : null,
          )
          .mockResolvedValueOnce(over.openTicket ?? null),
        // First findMany: recurringIssues; second findMany: recentRepairs
        findMany: jest
          .fn()
          .mockResolvedValueOnce(over.closed ?? [])
          .mockResolvedValueOnce(over.recent ?? []),
      },
      retirementRequest: {
        findFirst: jest
          .fn()
          .mockResolvedValue(over.waiting ? { id: 'r1' } : null),
      },
      $queryRaw: jest.fn().mockResolvedValue(over.common ?? []),
    };
    const settings = new FakeSettings(
      over.knowledgeOn === false ? { 'module.knowledge': false } : {},
    );
    return {
      prisma,
      service: new ConfigService(prisma as unknown as PrismaService, settings),
    };
  }

  it('answers 404 for an unknown or inactive truck', async () => {
    await expect(
      setup({ vehicle: null }).service.vehicleSummary('v1'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('returns the facts with the last driver when still active', async () => {
    const driver = {
      id: 'd1',
      name: 'Driver A',
      licenseNumber: 'A01-23-456789',
      isActive: true,
      deletedAt: null,
    };
    const { service, prisma } = setup({ driver });
    const out = await service.vehicleSummary('v1');
    expect(out.lastOdometer).toBe(5000);
    expect(out.lastDriver).toEqual({
      id: 'd1',
      name: 'Driver A',
      licenseNumber: 'A01-23-456789',
    });
    // Spec 0052, AC-38: a driverless newest ticket doesn't hide the last real driver
    expect(prisma.repairTicket.findFirst).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({
          driverId: { not: null },
        }) as unknown,
      }),
    );
    expect(out.openTicket).toBeNull();
    expect(out.recentRepairs).toEqual([]);
    expect(out.commonIssues).toEqual([]);
    expect(out.type).toEqual({ id: 't1', name: '6 wheeler' });
    // Spec 0029 (child 0005), AC-31 and AC-28
    expect(out.vmmsOdometer).toBe(5120);
    expect(out.retirementPending).toBe(false);
    // recentRepairs excludes null closedAt so Postgres DESC never puts nulls first
    expect(prisma.repairTicket.findMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: {
          vehicleId: 'v1',
          repairStatus: 'CLOSED',
          closedAt: { not: null },
        },
      }),
    );
  });

  it('says when the truck waits on VMMS to decide its retirement (child 0005, AC-28)', async () => {
    expect(
      (await setup({ waiting: true }).service.vehicleSummary('v1'))
        .retirementPending,
    ).toBe(true);
  });

  it('lists a category that reached the repeat count in the window with lastTicketId and lastMechanics (spec 0036 AC-14, spec 0048 AC-8)', async () => {
    const brakes = { id: 'c1', name: 'Brakes' };
    const closed = [1, 2, 3].map((n) => ({
      id: `t${n}`,
      repairNumber: `REP-${n}`,
      closedAt: new Date(`2026-11-0${n}T00:00:00Z`),
      issues: [{ category: brakes }],
      timeEntries:
        n === 3 ? [{ mechanic: { id: 'm1', name: 'Tech One' } }] : [],
      assignments: [{ mechanic: { id: 'm2', name: 'Tech Two' } }],
    }));
    const out = await setup({ closed }).service.vehicleSummary('v1');
    expect(out.repeatWindowDays).toBe(90);
    expect(out.recurringIssues).toEqual([
      {
        categoryId: 'c1',
        categoryName: 'Brakes',
        count: 3,
        lastTicketId: 't3',
        lastRepairNumber: 'REP-3',
        lastClosedAt: new Date('2026-11-03T00:00:00Z'),
        lastMechanics: [{ id: 'm1', name: 'Tech One' }],
      },
    ]);
  });

  it('returns widened openTicket, recentRepairs and commonIssues (spec 0048, AC-3, AC-4, AC-7)', async () => {
    const openTicket = {
      id: 't-open',
      repairNumber: 'REP-99',
      repairStatus: 'IN_PROGRESS',
      priority: 'HIGH',
      dueAt: new Date('2026-12-12T04:00:00.000Z'),
      issues: [
        { category: { name: 'Brakes' } },
        { category: { name: 'Cooling' } },
      ],
      assignments: [{ mechanic: { name: 'Tech One' } }],
    };
    const recent = [
      {
        closedAt: new Date('2026-11-20T05:00:00.000Z'),
        repairNumber: 'REP-50',
        issues: [
          {
            description: '[Brakes] Pad wear: grinding',
            categoryId: 'c1',
            knowledgeEntry: { name: 'Brake caliper rebuild' },
          },
          {
            description: '[Brakes] Second brake issue',
            categoryId: 'c1',
            knowledgeEntry: null,
          },
        ],
        assignments: [{ mechanic: { name: 'Tech One' } }],
      },
      {
        closedAt: new Date('2026-11-10T05:00:00.000Z'),
        repairNumber: 'REP-49',
        issues: [
          {
            description: '[Cooling] Radiator leak: dripping under hood',
            categoryId: 'c2',
            knowledgeEntry: null,
          },
        ],
        assignments: [],
      },
    ];
    const common = [
      {
        knowledgeEntryId: 'k1',
        name: 'Brake caliper rebuild',
        categoryId: 'c1',
        count: 4,
      },
    ];
    const out = await setup({
      openTicket,
      recent,
      common,
    }).service.vehicleSummary('v1');
    expect(out.openTicket).toEqual({
      id: 't-open',
      repairNumber: 'REP-99',
      repairStatus: 'IN_PROGRESS',
      priority: 'HIGH',
      dueAt: '2026-12-12T04:00:00.000Z',
      issues: ['Brakes', 'Cooling'],
      mechanics: ['Tech One'],
    });
    expect(out.recentRepairs).toEqual([
      {
        closedAt: '2026-11-20T05:00:00.000Z',
        repairNumber: 'REP-50',
        work: 'Brake caliper rebuild',
        categoryIds: ['c1'],
        mechanics: ['Tech One'],
      },
      {
        closedAt: '2026-11-10T05:00:00.000Z',
        repairNumber: 'REP-49',
        work: 'Radiator leak',
        categoryIds: ['c2'],
        mechanics: [],
      },
    ]);
    expect(out.commonIssues).toEqual(common);
  });

  it('returns empty commonIssues when the knowledge module is off', async () => {
    const out = await setup({
      knowledgeOn: false,
      common: [
        { knowledgeEntryId: 'k1', name: 'X', categoryId: 'c1', count: 3 },
      ],
    }).service.vehicleSummary('v1');
    expect(out.commonIssues).toEqual([]);
  });

  it('drops the last driver when they are now inactive', async () => {
    const driver = {
      id: 'd1',
      name: 'Driver A',
      licenseNumber: 'x',
      isActive: false,
      deletedAt: null,
    };
    expect(
      (await setup({ driver }).service.vehicleSummary('v1')).lastDriver,
    ).toBeNull();
  });
});
