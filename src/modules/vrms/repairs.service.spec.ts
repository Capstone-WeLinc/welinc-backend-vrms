import {
  BadRequestException,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Prisma, RepairStatus } from '@prisma/client';
import { UserRole } from '../../auth/built-in-roles.testing';
import { buildAbility } from '../../auth/permissions/ability.factory';
import {
  defaultAbility,
  FakePermissions,
} from '../../auth/permissions/permissions.fake';
import type { GarageAccess } from '../../auth/permissions/garage-access.service';
import { PermissionsGuard } from '../../auth/permissions/permissions.guard';
import type { PermissionsService } from '../../auth/permissions/permissions.service';
import { PrismaService } from '../../shared/prisma.service';
import { RepairsController } from './repairs.controller';
import { RepairsService } from './repairs.service';
import { hiddenAuditEvents } from './audit-events';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { FindRepairsQueryDto } from './dto/find-repairs-query.dto';
import {
  CreateRepairDto,
  MechanicAssignmentDto,
} from './dto/create-repair.dto';
import { UpdateRepairStatusDto } from './dto/update-repair-status.dto';
import { FakeSettings } from '../../settings/settings.fake';
import { FakeEmbeddings } from '../ai/embedding.fake';
import { FakeFleet } from '../integrations/fleet/vmms-fleet.fake';
import { fakeNotifications } from '../notifications/notifications.fake';

// Spec 0029: the VMMS repair event has its own tests (repairs.referral.spec.ts)
jest.mock('../integrations/vmms-repair-events', () => ({
  queueVmmsRepairEvent: jest.fn().mockResolvedValue({ skipped: 'NOT_LINKED' }),
}));

type JwtUser = {
  sub: string;
  email: string;
  name: string;
  roles: { role: UserRole; system: string }[];
  system: string;
};

const admin: JwtUser = {
  sub: 'a',
  email: 'vrms.admin@welinc.com',
  name: 'Victor Ramos',
  roles: [{ role: UserRole.ADMIN, system: 'VRMS' }],
  system: 'VRMS',
};
const mechanic: JwtUser = {
  sub: 'm',
  email: 'mech.juan@welinc.com',
  name: 'Juan dela Cruz',
  roles: [{ role: UserRole.MECHANIC, system: 'VRMS' }],
  system: 'VRMS',
};

// Under the default matrix (spec 0011, AC-14)
const asAdmin = defaultAbility(admin);
const asMechanic = defaultAbility(mechanic);
const readsNothing = buildAbility('x', new Set());
const MINE = {
  OR: [{ assignments: { some: { mechanic: { is: { authUserId: 'm' } } } } }],
};

function ticket(status: RepairStatus, totalCost: number | null) {
  return {
    id: `id-${Math.random()}`,
    repairNumber: 'REP-1',
    repairStatus: status,
    createdAt: new Date('2026-10-01T00:00:00Z'),
    updatedAt: new Date('2026-10-02T00:00:00Z'),
    closedAt: new Date('2026-10-02T00:00:00Z'),
    cancellationReason: null,
    isUnlocked: false,
    totalCost,
    vehicle: { plateNumber: 'ABC 123', model: 'Hilux' },
    driver: { name: 'Driver' },
    garage: { name: 'Sta. Rosa' },
    issues: [
      { description: '[Brakes] Worn pads' },
      { description: '[Engine] Oil leak' },
    ],
    assignments: [{ mechanic: { id: 'mech-1', name: 'Ana Cruz' } }],
  };
}

function setup() {
  const prisma = {
    // Spec 0029 (child 0005): no retirement waits
    retirementRequest: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    // Spec 0033, AC-5: the override closers of verifierless closed rows
    auditLog: { findMany: jest.fn().mockResolvedValue([]) },
    repairTicket: {
      findMany: jest
        .fn()
        .mockResolvedValue([
          ticket(RepairStatus.CLOSED, 4000),
          ticket(RepairStatus.CANCELLED, null),
        ]),
      groupBy: jest.fn().mockResolvedValue([
        {
          repairStatus: RepairStatus.CLOSED,
          _count: { _all: 30 },
          _sum: { totalCost: 120000 },
        },
        {
          repairStatus: RepairStatus.CANCELLED,
          _count: { _all: 5 },
          _sum: { totalCost: 999 },
        },
      ]),
    },
  };
  return {
    prisma,
    service: new RepairsService(
      prisma as unknown as PrismaService,
      new FakeSettings(),
      new FakeEmbeddings().asService(),
      new FakeFleet().asClient(),
      fakeNotifications(),
    ),
  };
}

/** The `where` of the first call to a mocked Prisma query. */
function whereOf(mock: jest.Mock): Prisma.RepairTicketWhereInput {
  const [args] = mock.mock.calls[0] as [
    { where: Prisma.RepairTicketWhereInput },
  ];
  return args.where;
}

describe('RepairsService.findHistory', () => {
  it('summarises every matching row with the same where as the list, spend from closed rows only', async () => {
    const { prisma, service } = setup();
    const res = await service.findHistory(
      {
        garageId: '00000000-0000-4000-8000-000000000001',
        from: '2026-10-01T00:00:00Z',
        to: '2026-11-01T00:00:00Z',
        page: 1,
        limit: 2,
      },
      asAdmin,
    );
    expect(res.summary).toEqual({
      finished: 35,
      closed: 30,
      cancelled: 5,
      spend: 120000,
    });
    expect(res.total).toBe(35);
    const listWhere = whereOf(prisma.repairTicket.findMany);
    expect(whereOf(prisma.repairTicket.groupBy)).toBe(listWhere);
    expect(listWhere.closedAt).toEqual({
      gte: new Date('2026-10-01T00:00:00Z'),
      lt: new Date('2026-11-01T00:00:00Z'),
    });
    expect(res.data[0]).toMatchObject({
      totalCost: 4000,
      closedAt: '2026-10-02T00:00:00.000Z',
      isUnlocked: false,
      issueDescription: '[Brakes] Worn pads, [Engine] Oil leak',
      mechanics: [{ id: 'mech-1', name: 'Ana Cruz' }],
    });
  });

  it('gives a mechanic only assigned tickets, with no costs and spend null', async () => {
    const { prisma, service } = setup();
    const res = await service.findHistory({}, asMechanic);
    expect(whereOf(prisma.repairTicket.findMany).AND).toEqual([MINE]);
    expect(res.summary.spend).toBeNull();
    expect(res.data.every((row) => row.totalCost === null)).toBe(true);
    expect(res.data[0]).toHaveProperty('isUnlocked');
  });

  it('answers empty with no query when the caller may read no ticket', async () => {
    const { prisma, service } = setup();
    const res = await service.findHistory({}, readsNothing);
    expect(res).toEqual({
      data: [],
      total: 0,
      summary: { finished: 0, closed: 0, cancelled: 0, spend: null },
      verifiers: [],
    });
    expect(prisma.repairTicket.findMany).not.toHaveBeenCalled();
  });

  it('holds only finished tickets by default, never an open one like ON_HOLD (AC-4a)', async () => {
    const { prisma, service } = setup();
    await service.findHistory({}, asAdmin);
    expect(whereOf(prisma.repairTicket.findMany).repairStatus).toEqual({
      in: [RepairStatus.CLOSED, RepairStatus.CANCELLED],
    });
  });

  describe('the verifier (feature 23)', () => {
    const RAMON = '00000000-0000-4000-8000-000000000020';
    const VICTOR = '00000000-0000-4000-8000-000000000002';

    const STATUS_GROUPS = [
      {
        repairStatus: RepairStatus.CLOSED,
        _count: { _all: 30 },
        _sum: { totalCost: 120000 },
      },
      {
        repairStatus: RepairStatus.CANCELLED,
        _count: { _all: 5 },
        _sum: { totalCost: 999 },
      },
    ];

    /** setup() whose groupBy by verifier answers `verifierGroups`; the status groupBy keeps its totals. */
    function setupWithVerifiers(
      verifierGroups: {
        verifiedByUserId: string | null;
        verifiedByName: string | null;
        _max: { verifiedAt: Date | null };
      }[],
    ) {
      const made = setup();
      made.prisma.repairTicket.groupBy.mockImplementation(
        (args: { by: string[] }) =>
          Promise.resolve(
            args.by.includes('verifiedByUserId')
              ? verifierGroups
              : STATUS_GROUPS,
          ),
      );
      return made;
    }

    const at = (iso: string) => ({ verifiedAt: new Date(iso) });

    it('returns who verified a closed row and when, and null for a cancelled row', async () => {
      const { prisma, service } = setupWithVerifiers([]);
      prisma.repairTicket.findMany.mockResolvedValue([
        {
          ...ticket(RepairStatus.CLOSED, 4000),
          verifiedByName: 'Ramon Villanueva',
          ...at('2026-10-02T08:30:00Z'),
        },
        {
          ...ticket(RepairStatus.CANCELLED, null),
          verifiedByName: null,
          verifiedAt: null,
        },
      ]);
      const res = await service.findHistory({}, asAdmin);
      expect(res.data[0]).toMatchObject({
        verifiedByName: 'Ramon Villanueva',
        verifiedAt: '2026-10-02T08:30:00.000Z',
      });
      expect(res.data[1]).toMatchObject({
        verifiedByName: null,
        verifiedAt: null,
      });
    });

    it('narrows rows, count and summary by verifiedBy with one shared where', async () => {
      const { prisma, service } = setupWithVerifiers([]);
      await service.findHistory({ verifiedBy: RAMON }, asAdmin);
      const listWhere = whereOf(prisma.repairTicket.findMany);
      expect(listWhere.verifiedByUserId).toBe(RAMON);
      expect(whereOf(prisma.repairTicket.groupBy)).toBe(listWhere);
    });

    it('leaves the verifier out of the where when none is asked for', async () => {
      const { prisma, service } = setupWithVerifiers([]);
      await service.findHistory({}, asAdmin);
      expect(
        whereOf(prisma.repairTicket.findMany).verifiedByUserId,
      ).toBeUndefined();
    });

    it('lists every verifier by name, ignoring the other filters', async () => {
      const { prisma, service } = setupWithVerifiers([
        {
          verifiedByUserId: VICTOR,
          verifiedByName: 'Victor Ramos',
          _max: at('2026-10-01T00:00:00Z'),
        },
        {
          verifiedByUserId: RAMON,
          verifiedByName: 'Ramon Villanueva',
          _max: at('2026-10-02T00:00:00Z'),
        },
      ]);
      const res = await service.findHistory(
        { verifiedBy: RAMON, garageId: '00000000-0000-4000-8000-000000000001' },
        asAdmin,
      );
      expect(res.verifiers).toEqual([
        { id: RAMON, name: 'Ramon Villanueva' },
        { id: VICTOR, name: 'Victor Ramos' },
      ]);
      const calls = prisma.repairTicket.groupBy.mock.calls as [
        { by: string[]; where: Prisma.RepairTicketWhereInput },
      ][];
      const verifierWhere = calls.find(([a]) =>
        a.by.includes('verifiedByUserId'),
      )![0].where;
      expect(verifierWhere.garageId).toBeUndefined();
      expect(verifierWhere.verifiedByUserId).toEqual({ not: null });
      expect(verifierWhere.repairStatus).toBe(RepairStatus.CLOSED);
    });

    it('shows a renamed verifier once, under the name from the latest verification', async () => {
      const { service } = setupWithVerifiers([
        {
          verifiedByUserId: RAMON,
          verifiedByName: 'Ramon V.',
          _max: at('2026-09-01T00:00:00Z'),
        },
        {
          verifiedByUserId: RAMON,
          verifiedByName: 'Ramon Villanueva',
          _max: at('2026-10-01T00:00:00Z'),
        },
      ]);
      const res = await service.findHistory({}, asAdmin);
      expect(res.verifiers).toEqual([{ id: RAMON, name: 'Ramon Villanueva' }]);
    });

    it('skips a group with no verifier id or no name', async () => {
      const { service } = setupWithVerifiers([
        {
          verifiedByUserId: null,
          verifiedByName: null,
          _max: { verifiedAt: null },
        },
        {
          verifiedByUserId: RAMON,
          verifiedByName: null,
          _max: { verifiedAt: null },
        },
      ]);
      const res = await service.findHistory({}, asAdmin);
      expect(res.verifiers).toEqual([]);
    });

    it('limits a mechanic to the verifiers of tickets they can read', async () => {
      const { prisma, service } = setupWithVerifiers([]);
      await service.findHistory({}, asMechanic);
      const calls = prisma.repairTicket.groupBy.mock.calls as [
        { by: string[]; where: Prisma.RepairTicketWhereInput },
      ][];
      const verifierWhere = calls.find(([a]) =>
        a.by.includes('verifiedByUserId'),
      )![0].where;
      expect(verifierWhere.AND).toEqual([MINE]);
    });
  });

  it('rejects a range where from is not before to', async () => {
    const { service } = setup();
    await expect(
      service.findHistory(
        { from: '2026-10-02T00:00:00Z', to: '2026-10-01T00:00:00Z' },
        asAdmin,
      ),
    ).rejects.toThrow('"from" must be before "to"');
  });
});

describe('audit routes', () => {
  const guard = new PermissionsGuard(
    new Reflector(),
    new FakePermissions() as unknown as PermissionsService,
    new FakeSettings(),
    { forPerson: () => Promise.resolve(null) } as unknown as GarageAccess,
  );
  const context = (handler: (...args: never[]) => unknown, user: JwtUser) =>
    ({
      getHandler: () => handler,
      getClass: () => RepairsController,
      switchToHttp: () => ({
        getRequest: () => ({
          user,
          headers: {},
          method: 'GET',
          path: '/vrms/repairs/audit-logs',
        }),
      }),
    }) as unknown as ExecutionContext;

  it.each(['findAuditEvents', 'findAuditActors'] as const)(
    '%s needs audit.view, which only Admin holds by default (a mechanic gets 403)',
    async (name) => {
      const handler = RepairsController.prototype[name];
      await expect(guard.canActivate(context(handler, admin))).resolves.toBe(
        true,
      );
      await expect(
        guard.canActivate(context(handler, mechanic)),
      ).rejects.toBeInstanceOf(ForbiddenException);
    },
  );
});

function openTicket(costs: {
  partsCost: number | null;
  laborCost: number | null;
  totalCost: number | null;
}) {
  return {
    ...ticket(RepairStatus.ASSIGNED, costs.totalCost),
    ...costs,
    closedAt: null,
    priority: 'MEDIUM',
    odometer: 1000,
    dueAt: null,
    dueAtSource: null,
    reportedByName: 'Victor Ramos',
    verifiedByName: null,
    verifiedAt: null,
    lastActivityAt: new Date('2026-10-02T00:00:00Z'),
    statusChangedAt: new Date('2026-10-02T00:00:00Z'),
    remarks: null,
    isLumpSum: true,
    unlockReason: null,
    driver: { name: 'Driver', isVerified: true },
    issues: [],
    assignments: [],
    repairParts: [],
    transferRequests: [],
    auditLogs: [],
  };
}

function listSetup() {
  const prisma = {
    // Spec 0029 (child 0005): no retirement waits
    retirementRequest: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    repairTicket: {
      count: jest.fn().mockResolvedValue(1),
      findMany: jest
        .fn()
        .mockResolvedValue([
          openTicket({ partsCost: 0, laborCost: 0, totalCost: 0 }),
        ]),
    },
  };
  return {
    prisma,
    service: new RepairsService(
      prisma as unknown as PrismaService,
      new FakeSettings(),
      new FakeEmbeddings().asService(),
      new FakeFleet().asClient(),
      fakeNotifications(),
    ),
  };
}

/** The full args of the first call to a mocked Prisma query. */
function argsOf(mock: jest.Mock) {
  return (mock.mock.calls[0] as [Record<string, unknown>])[0];
}

const GARAGE = '00000000-0000-4000-8000-000000000001';
const MECHANIC = '00000000-0000-4000-8000-000000000002';
const NOW = new Date('2026-10-22T08:00:00Z');

describe('RepairsService.findAll', () => {
  it('orders by due date with no due date last, then newest, then id, the same for count and rows', async () => {
    const { prisma, service } = listSetup();
    await service.findAll({ page: 2, limit: 20 }, asAdmin);
    const args = argsOf(prisma.repairTicket.findMany);
    expect(args.orderBy).toEqual([
      { dueAt: { sort: 'asc', nulls: 'last' } },
      { createdAt: 'desc' },
      { id: 'desc' },
    ]);
    expect(args).toMatchObject({ skip: 20, take: 20 });
    expect(whereOf(prisma.repairTicket.count)).toBe(args.where);
  });

  it('orders For verification by the time it last changed status, oldest first, then id (spec 0015, AC-9)', async () => {
    const { prisma, service } = listSetup();
    await service.findAll(
      { status: RepairStatus.FOR_VERIFICATION, garageId: GARAGE },
      asAdmin,
    );
    expect(argsOf(prisma.repairTicket.findMany).orderBy).toEqual([
      { statusChangedAt: 'asc' },
      { id: 'asc' },
    ]);
  });

  it('holds every open status by default (ON_HOLD included) and returns every row with no paging', async () => {
    const { prisma, service } = listSetup();
    await service.findAll({}, asAdmin);
    const args = argsOf(prisma.repairTicket.findMany);
    expect(args.where).toEqual({
      // ticket.view_all: every ticket
      AND: [{}],
      repairStatus: {
        in: [
          RepairStatus.OPEN,
          RepairStatus.ASSIGNED,
          RepairStatus.IN_PROGRESS,
          RepairStatus.ON_HOLD,
          RepairStatus.FOR_VERIFICATION,
          RepairStatus.OUTSOURCED,
          RepairStatus.PENDING_APPROVAL,
        ],
      },
    });
    expect(args).not.toHaveProperty('skip');
    expect(args).not.toHaveProperty('take');
  });

  it('defaults the missing half of page and limit', async () => {
    const { prisma, service } = listSetup();
    await service.findAll({ page: 3 }, asAdmin);
    expect(argsOf(prisma.repairTicket.findMany)).toMatchObject({
      skip: 40,
      take: 20,
    });
  });

  it('narrows by status, garage and mechanic on the server', async () => {
    const { prisma, service } = listSetup();
    await service.findAll(
      {
        status: RepairStatus.IN_PROGRESS,
        garageId: GARAGE,
        mechanicId: MECHANIC,
      },
      asAdmin,
    );
    const where = whereOf(prisma.repairTicket.findMany);
    expect(where).toMatchObject({
      repairStatus: RepairStatus.IN_PROGRESS,
      assignments: { some: { mechanicId: MECHANIC } },
    });
    expect(where.AND).toContainEqual({ garageId: { in: [GARAGE] } });
  });

  // Spec 0046, AC-12: the top bar's picker
  it('leaves the views of the caller’s own work at every garage', async () => {
    const { prisma, service } = listSetup();
    await service.findAll({ view: 'active', garageId: GARAGE }, asAdmin, 'u1');
    expect(whereOf(prisma.repairTicket.findMany).AND).not.toContainEqual({
      garageId: { in: [GARAGE] },
    });
  });

  it('gives nothing for a picked garage the limited caller does not have', async () => {
    const { prisma, service } = listSetup();
    const limited = buildAbility(
      'chief',
      new Set(['ticket.view', 'ticket.view_all'] as const),
      ['00000000-0000-4000-8000-0000000000aa'],
    );
    await service.findAll({ garageId: GARAGE }, limited, 'chief');
    expect(whereOf(prisma.repairTicket.findMany).AND).toContainEqual({
      garageId: { in: [] },
    });
  });

  it('keeps only open non-pending tickets past due or past shop expectedAt for overdue (spec 0047, AC-8)', async () => {
    jest.useFakeTimers().setSystemTime(NOW);
    const { prisma, service } = listSetup();
    await service.findAll(
      { overdue: true, status: RepairStatus.CLOSED },
      asAdmin,
    );
    const where = whereOf(prisma.repairTicket.findMany);
    expect(where.repairStatus).toBe(RepairStatus.CLOSED);
    expect(where.AND).toEqual([
      {},
      {
        repairStatus: {
          in: [
            RepairStatus.OPEN,
            RepairStatus.ASSIGNED,
            RepairStatus.IN_PROGRESS,
            RepairStatus.ON_HOLD,
            RepairStatus.FOR_VERIFICATION,
            RepairStatus.OUTSOURCED,
          ],
        },
        OR: [
          { dueAt: { lt: NOW } },
          {
            outsourcedJobs: {
              some: {
                state: 'AT_SHOP',
                expectedAt: { lt: NOW },
              },
            },
          },
        ],
      },
    ]);
    jest.useRealTimers();
  });

  // covers: AC-35 (spec 0029), the "Truck removed in VMMS" flag and its list filter
  it('keeps only open tickets on a truck VMMS removed for truckRemoved, whatever the status', async () => {
    const { prisma, service } = listSetup();
    await service.findAll(
      { truckRemoved: true, status: RepairStatus.CLOSED },
      asAdmin,
    );
    const where = whereOf(prisma.repairTicket.findMany);
    expect(where.repairStatus).toBe(RepairStatus.CLOSED);
    expect(where.AND).toEqual([
      {},
      {
        repairStatus: {
          in: [
            RepairStatus.OPEN,
            RepairStatus.ASSIGNED,
            RepairStatus.IN_PROGRESS,
            RepairStatus.ON_HOLD,
            RepairStatus.FOR_VERIFICATION,
            RepairStatus.OUTSOURCED,
            RepairStatus.PENDING_APPROVAL,
          ],
        },
      },
      { vehicle: { isActive: false } },
    ]);
  });

  it('adds no truck filter when truckRemoved is not asked for', async () => {
    const { prisma, service } = listSetup();
    await service.findAll({}, asAdmin);
    expect(JSON.stringify(whereOf(prisma.repairTicket.findMany))).not.toContain(
      '"isActive"',
    );
  });

  it.each([
    [
      'an open ticket on an inactive truck',
      RepairStatus.IN_PROGRESS,
      false,
      true,
    ],
    [
      'an open ticket on an active truck',
      RepairStatus.IN_PROGRESS,
      true,
      false,
    ],
    ['a closed ticket on an inactive truck', RepairStatus.CLOSED, false, false],
    [
      'a cancelled ticket on an inactive truck',
      RepairStatus.CANCELLED,
      false,
      false,
    ],
  ])(
    'flags truckRemoved on %s as %s truck active=%s',
    async (_name, status, truckActive, flagged) => {
      const { prisma, service } = listSetup();
      prisma.repairTicket.findMany.mockResolvedValue([
        {
          ...openTicket({ partsCost: 0, laborCost: 0, totalCost: 0 }),
          repairStatus: status,
          vehicle: {
            plateNumber: 'ABC 123',
            model: 'Hilux',
            status: 'AVAILABLE',
            isActive: truckActive,
          },
        },
      ]);
      const { data } = await service.findAll({}, asAdmin);
      expect(data[0].truckRemoved).toBe(flagged);
    },
  );

  it("keeps a mechanic's own scope even with a mechanicId filter", async () => {
    const { prisma, service } = listSetup();
    await service.findAll({ mechanicId: MECHANIC }, asMechanic);
    const where = whereOf(prisma.repairTicket.findMany);
    expect(where.AND).toEqual([MINE]);
    expect(where.assignments).toEqual({ some: { mechanicId: MECHANIC } });
  });

  it('answers empty with no query when the caller may read no ticket', async () => {
    const { prisma, service } = listSetup();
    expect(await service.findAll({}, readsNothing)).toEqual({
      data: [],
      total: 0,
    });
    expect(prisma.repairTicket.findMany).not.toHaveBeenCalled();
  });

  it('carries mechanicCount, driverId and the edit stamp on every row (spec 0019, AC-13, AC-19)', async () => {
    const { prisma, service } = listSetup();
    const none = openTicket({ partsCost: 0, laborCost: 0, totalCost: 0 });
    const two = {
      ...none,
      id: 'two',
      driverId: 'driver-1',
      editedAt: new Date('2026-11-03T01:00:00Z'),
      editedByName: 'Ana Admin',
      assignments: [
        { mechanic: { id: 'a', name: 'A', isActive: true } },
        { mechanic: { id: 'b', name: 'B', isActive: true } },
      ],
    };
    prisma.repairTicket.findMany.mockResolvedValue([none, two]);
    const res = await service.findAll({}, asAdmin);
    expect(res.data.map((r) => r.mechanicCount)).toEqual([0, 2]);
    expect(res.data[1]).toMatchObject({
      driverId: 'driver-1',
      editedAt: '2026-11-03T01:00:00.000Z',
      editedByName: 'Ana Admin',
    });
    expect(res.data[0].editedAt).toBeNull();
  });

  it('sends a stored 0 cost as 0, not null', async () => {
    const { service } = listSetup();
    const res = await service.findAll({}, asAdmin);
    expect(res.data[0]).toMatchObject({
      partsCost: 0,
      laborCost: 0,
      totalCost: 0,
    });
  });
});

describe('RepairsService.findAuditEvents', () => {
  it("keeps one ticket's events for ticketId", async () => {
    const prisma = { auditLog: { findMany: jest.fn().mockResolvedValue([]) } };
    const service = new RepairsService(
      prisma as unknown as PrismaService,
      new FakeSettings(),
      new FakeEmbeddings().asService(),
      new FakeFleet().asClient(),
      fakeNotifications(),
    );
    await service.findAuditEvents({ ticketId: GARAGE }, asAdmin);
    const [args] = prisma.auditLog.findMany.mock.calls[0] as [
      { where: Prisma.AuditLogWhereInput },
    ];
    expect(args.where.AND).toEqual([{ repairTicketId: GARAGE }]);
  });

  // Spec 0017, AC-16: one ticket's Activity and the global Audit logs both apply the fragment
  it.each([
    ['the ticket Activity', { ticketId: GARAGE }],
    ['the global Audit logs', {}],
  ])(
    'hides receipt and document events in %s without ticket.costs.view',
    async (_reader, query) => {
      const prisma = {
        // Spec 0029 (child 0005): no retirement waits
        retirementRequest: {
          findFirst: jest.fn().mockResolvedValue(null),
          findUnique: jest.fn().mockResolvedValue(null),
        },
        auditLog: { findMany: jest.fn().mockResolvedValue([]) },
      };
      const service = new RepairsService(
        prisma as unknown as PrismaService,
        new FakeSettings(),
        new FakeEmbeddings().asService(),
        new FakeFleet().asClient(),
        fakeNotifications(),
      );

      await service.findAuditEvents(query, asMechanic);
      await service.findAuditEvents(query, asAdmin);
      const [[hiding], [showing]] = prisma.auditLog.findMany.mock.calls as [
        { where: { AND: Prisma.AuditLogWhereInput[] } },
      ][];

      expect(hiding.where.AND).toContainEqual(hiddenAuditEvents(false));
      // Spec 0021, AC-12: COST_UPDATE rows are hidden beside the documents
      expect(hiddenAuditEvents(false)).toEqual({
        AND: [
          {
            NOT: {
              action: { in: ['ATTACHMENT_ADDED', 'ATTACHMENT_REMOVED'] },
              OR: [
                {
                  changes: {
                    array_contains: [{ field: 'kind', after: 'RECEIPT' }],
                  },
                },
                {
                  changes: {
                    array_contains: [
                      { field: 'kind', after: 'OTHER_DOCUMENT' },
                    ],
                  },
                },
              ],
            },
          },
          { action: { not: 'COST_UPDATE' } },
        ],
      });
      expect(showing.where.AND).not.toContainEqual(hiddenAuditEvents(false));
      expect(hiddenAuditEvents(true)).toBeNull();
    },
  );

  // Spec 0021, AC-9 to AC-12
  describe('categories, types and role (spec 0021)', () => {
    const run = async (
      query: Record<string, unknown>,
      ability: typeof asAdmin = asAdmin,
    ) => {
      const prisma = {
        // Spec 0029 (child 0005): no retirement waits
        retirementRequest: {
          findFirst: jest.fn().mockResolvedValue(null),
          findUnique: jest.fn().mockResolvedValue(null),
        },
        auditLog: { findMany: jest.fn().mockResolvedValue([]) },
      };
      const service = new RepairsService(
        prisma as unknown as PrismaService,
        new FakeSettings(),
        new FakeEmbeddings().asService(),
        new FakeFleet().asClient(),
        fakeNotifications(),
      );
      await service.findAuditEvents(query, ability);
      const [args] = prisma.auditLog.findMany.mock.calls[0] as [
        { where: { AND: Prisma.AuditLogWhereInput[] } },
      ];
      return args.where.AND;
    };

    it('expands categories and adds types as one union action list', async () => {
      const and = await run({
        categories: ['CHECKLIST'],
        types: ['COST_UPDATE'],
      });
      expect(and).toEqual([
        {
          action: {
            in: [
              'COST_UPDATE',
              'STEP_CHECKED',
              'STEP_UNCHECKED',
              'STEP_ADDED',
              'STEP_REMOVED',
              'STEP_EDITED',
              'STEP_MOVED',
              'TIME_AUTO_STOPPED',
              'TIME_STOPPED',
              'TIME_CORRECTED',
              'TIME_ADDED',
              'TIME_REMOVED',
            ],
          },
        },
      ]);
    });

    it('merges the old type parameter into types', async () => {
      const and = await run({ type: 'UNLOCK', types: ['LOCKED'] });
      expect(and).toEqual([{ action: { in: ['LOCKED', 'UNLOCK'] } }]);
    });

    it('matches SYSTEM on no user id and no email, and other roles on actorRole', async () => {
      expect(await run({ actorRole: 'SYSTEM' })).toEqual([
        { actorUserId: null, actorEmail: null },
      ]);
      expect(await run({ actorRole: 'CHIEF_MECHANIC' })).toEqual([
        { actorRole: 'CHIEF_MECHANIC' },
      ]);
    });

    it('still ANDs the cost hiding in when a caller without costs asks for COSTS', async () => {
      const and = await run({ categories: ['COSTS'] }, asMechanic);
      expect(and).toEqual([
        { action: { in: ['COST_UPDATE'] } },
        hiddenAuditEvents(false),
      ]);
    });

    it('returns the catalog in AC-7 order, without COSTS for a caller who cannot view costs', () => {
      const service = new RepairsService(
        {} as PrismaService,
        new FakeSettings(),
        new FakeEmbeddings().asService(),
        new FakeFleet().asClient(),
        fakeNotifications(),
      );
      const full = service.findAuditCatalog(asAdmin);
      expect(full.map((c) => c.category)).toEqual([
        'STATUS',
        'ASSIGNMENT',
        'EDITS',
        'COSTS',
        'FILES',
        'CHECKLIST',
        'KNOWLEDGE',
        'REPORTS',
      ]);
      expect(full.find((c) => c.category === 'CHECKLIST')?.types).toEqual([
        'STEP_CHECKED',
        'STEP_UNCHECKED',
        'STEP_ADDED',
        'STEP_REMOVED',
        'STEP_EDITED',
        'STEP_MOVED',
        'TIME_AUTO_STOPPED',
        'TIME_STOPPED',
        'TIME_CORRECTED',
        'TIME_ADDED',
        'TIME_REMOVED',
      ]);
      expect(
        service.findAuditCatalog(asMechanic).map((c) => c.category),
      ).not.toContain('COSTS');
    });
  });

  it('matches the Person filter on the welinc-auth id in actorUserId (spec 0009, AC-10)', async () => {
    const prisma = { auditLog: { findMany: jest.fn().mockResolvedValue([]) } };
    const service = new RepairsService(
      prisma as unknown as PrismaService,
      new FakeSettings(),
      new FakeEmbeddings().asService(),
      new FakeFleet().asClient(),
      fakeNotifications(),
    );
    await service.findAuditEvents({ actorId: GARAGE }, asAdmin);
    const [args] = prisma.auditLog.findMany.mock.calls[0] as [
      { where: Prisma.AuditLogWhereInput },
    ];
    expect(args.where.AND).toEqual([{ actorUserId: GARAGE }]);
  });
});

describe('RepairsService.create mechanics (spec 0009 AC-27, spec 0010 AC-12)', () => {
  const MECH_ID = '00000000-0000-4000-8000-0000000000aa';
  const dto = (mechanics: object[]) =>
    ({
      vehiclePlate: 'ABC 123',
      garageLocation: 'Sta. Rosa',
      driverId: '00000000-0000-4000-8000-0000000000d1',
      accountType: 'ONLINE',
      odometerReading: 1000,
      issues: [],
      mechanics,
    }) as unknown as CreateRepairDto;

  function createSetup(activeCount: number) {
    const prisma = {
      // Spec 0029 (child 0005): no retirement waits
      retirementRequest: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
      },
      vehicle: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'v1', vmmsVehicleId: 'vmms-v1' }),
        update: jest.fn(),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ odometer: 0 }),
      },
      garage: { findFirst: jest.fn().mockResolvedValue({ id: 'g1' }) },
      issueCategory: { findMany: jest.fn().mockResolvedValue([]) },
      knowledgeEntry: { findMany: jest.fn().mockResolvedValue([]) },
      driver: {
        findFirst: jest.fn().mockResolvedValue({ id: 'd1' }),
        findUnique: jest.fn().mockResolvedValue({ id: 'd1' }),
        update: jest.fn().mockResolvedValue({ id: 'd1' }),
        create: jest.fn(),
      },
      mechanic: {
        findMany: jest
          .fn()
          .mockResolvedValue(
            activeCount > 0 ? [{ id: MECH_ID, name: 'Mia Cruz' }] : [],
          ),
      },
      $queryRaw: jest
        .fn()
        .mockResolvedValue([{ id: 'v1', status: 'AVAILABLE' }]),
      repairTicket: {
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _max: { odometer: null } }),
        create: jest.fn().mockRejectedValue(new Error('stop here')),
      },
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) =>
      fn(prisma),
    );
    return {
      prisma,
      service: new RepairsService(
        prisma as unknown as PrismaService,
        new FakeSettings(),
        new FakeEmbeddings().asService(),
        new FakeFleet().asClient(),
        fakeNotifications(),
      ),
    };
  }

  it('answers 400 MECHANIC_NOT_ASSIGNABLE for an unknown, inactive, non-assignable or other-garage id', async () => {
    const { service, prisma } = createSetup(0);

    const run = service.create(
      dto([{ id: MECH_ID }]),
      admin,
      defaultAbility(admin),
    );

    await expect(run).rejects.toBeInstanceOf(BadRequestException);
    await expect(run).rejects.toMatchObject({
      response: { code: 'MECHANIC_NOT_ASSIGNABLE' },
    });
    expect(prisma.vehicle.update).not.toHaveBeenCalled();
  });

  // Follow up from the review: a rejected ticket leaves nothing behind
  it('writes no driver row when a mechanic is rejected', async () => {
    const { service, prisma } = createSetup(0);

    await service
      .create(dto([{ id: MECH_ID }]), admin, defaultAbility(admin))
      .catch(() => {});

    expect(prisma.driver.findUnique).not.toHaveBeenCalled();
    expect(prisma.driver.update).not.toHaveBeenCalled();
    expect(prisma.driver.create).not.toHaveBeenCalled();
  });

  it('looks mechanics up by id, active, assignable and ticket garage only, never by name', async () => {
    const { service, prisma } = createSetup(0);

    await service
      .create(dto([{ id: MECH_ID }]), admin, defaultAbility(admin))
      .catch(() => {});

    expect(prisma.mechanic.findMany).toHaveBeenCalledWith({
      where: {
        id: { in: [MECH_ID] },
        isActive: true,
        assignable: true,
        garageId: 'g1',
      },
      select: { id: true, name: true },
    });
  });

  it('goes on to the ticket when every id is an active row', async () => {
    const { service, prisma } = createSetup(1);

    await expect(
      service.create(dto([{ id: MECH_ID }]), admin, defaultAbility(admin)),
    ).rejects.toThrow('stop here');

    expect(prisma.repairTicket.create).toHaveBeenCalled();
  });

  describe('the mechanic item in the request body', () => {
    // The same options as the global ValidationPipe in main.ts
    const check = (body: object) =>
      validate(plainToInstance(MechanicAssignmentDto, body), {
        whitelist: true,
        forbidNonWhitelisted: true,
      });

    it('needs a uuid id', async () => {
      expect(await check({})).not.toHaveLength(0);
      expect(await check({ id: 'not-a-uuid' })).not.toHaveLength(0);
      expect(await check({ id: MECH_ID })).toHaveLength(0);
    });

    it('rejects an outsourced mechanic (400)', async () => {
      expect(
        await check({
          isOutsourced: true,
          name: 'Shop Guy',
          shopName: 'Fix It',
        }),
      ).not.toHaveLength(0);
    });
  });
});

describe('RepairsService.findAuditActors (AC-10)', () => {
  function actorsSetup(
    rows: { userId: string; actorName: string | null; email: string | null }[],
  ) {
    const queryRaw = jest.fn().mockResolvedValue(rows);
    const prisma = { $queryRaw: queryRaw };
    return {
      queryRaw,
      service: new RepairsService(
        prisma as unknown as PrismaService,
        new FakeSettings(),
        new FakeEmbeddings().asService(),
        new FakeFleet().asClient(),
        fakeNotifications(),
      ),
    };
  }

  it('maps each row to an id, a name and an email', async () => {
    const { service } = actorsSetup([
      { userId: 'u1', actorName: 'Ana', email: 'ana@welinc.com' },
    ]);

    expect(await service.findAuditActors()).toEqual([
      { id: 'u1', name: 'Ana', email: 'ana@welinc.com' },
    ]);
  });

  it('falls back to the email when the name is null, and to an empty name when both are', async () => {
    const { service } = actorsSetup([
      { userId: 'u1', actorName: null, email: 'ana@welinc.com' },
      { userId: 'u2', actorName: null, email: null },
    ]);

    const actors = await service.findAuditActors();

    expect(actors.find((a) => a.id === 'u1')?.name).toBe('ana@welinc.com');
    expect(actors.find((a) => a.id === 'u2')?.name).toBe('');
  });

  it('sorts the list by name', async () => {
    const { service } = actorsSetup([
      { userId: 'u1', actorName: 'Zed', email: null },
      { userId: 'u2', actorName: 'Ana', email: null },
      { userId: 'u3', actorName: 'Mia', email: null },
    ]);

    const actors = await service.findAuditActors();

    expect(actors.map((a) => a.name)).toEqual(['Ana', 'Mia', 'Zed']);
  });

  it('asks for one newest row per user and leaves out null user ids', async () => {
    const { service, queryRaw } = actorsSetup([]);

    await service.findAuditActors();

    const [strings] = queryRaw.mock.calls[0] as [string[]];
    const sql = strings.join(' ').replace(/\s+/g, ' ');
    expect(sql).toContain('DISTINCT ON (actor_user_id)');
    expect(sql).toContain('WHERE actor_user_id IS NOT NULL');
    expect(sql).toContain('ORDER BY actor_user_id, created_at DESC, id DESC');
  });
});

describe('request limits', () => {
  it.each(['remarks', 'cancellationReason'] as const)(
    'rejects a %s over 500 characters and accepts 500',
    async (field) => {
      const errorsFor = (length: number) =>
        validate(
          plainToInstance(UpdateRepairStatusDto, {
            status: RepairStatus.CANCELLED,
            lastUpdatedAt: '2026-10-29T01:00:00.000Z',
            [field]: 'x'.repeat(length),
          }),
        );
      expect(await errorsFor(500)).toHaveLength(0);
      expect((await errorsFor(501)).map((e) => e.property)).toEqual([field]);
    },
  );

  // Spec 0014, AC-12: required and an ISO date, so a missing or malformed value is a 400
  it.each([undefined, 'yesterday'])(
    'rejects a status body with lastUpdatedAt %p',
    async (lastUpdatedAt) => {
      const errors = await validate(
        plainToInstance(UpdateRepairStatusDto, {
          status: RepairStatus.CANCELLED,
          lastUpdatedAt,
        }),
      );
      expect(errors.map((e) => e.property)).toEqual(['lastUpdatedAt']);
    },
  );

  it.each([
    [{ overdue: 'yes' }, 'overdue'],
    [{ stage: 'unknown' }, 'stage'],
    [{ garageId: 'not-a-uuid' }, 'garageId'],
    [{ status: 'DONE' }, 'status'],
    [{ page: '0' }, 'page'],
  ])('rejects a bad list query %j', async (query, property) => {
    const errors = await validate(plainToInstance(FindRepairsQueryDto, query));
    expect(errors.map((e) => e.property)).toEqual([property]);
  });

  // covers: AC-35 (spec 0029)
  it('reads truckRemoved=true as a boolean and refuses other text', async () => {
    expect(
      plainToInstance(FindRepairsQueryDto, { truckRemoved: 'true' })
        .truckRemoved,
    ).toBe(true);
    const errors = await validate(
      plainToInstance(FindRepairsQueryDto, { truckRemoved: 'yes' }),
    );
    expect(errors.map((e) => e.property)).toEqual(['truckRemoved']);
  });

  it('reads overdue=true and overdue=1 as booleans', () => {
    expect(
      plainToInstance(FindRepairsQueryDto, { overdue: 'true' }).overdue,
    ).toBe(true);
    expect(plainToInstance(FindRepairsQueryDto, { overdue: '1' }).overdue).toBe(
      true,
    );
    expect(plainToInstance(FindRepairsQueryDto, { overdue: '0' }).overdue).toBe(
      false,
    );
  });

  it('applies stage= alongside garageId on findAll (spec 0047)', async () => {
    const { prisma, service } = listSetup();
    await service.findAll(
      { garageId: GARAGE, stage: 'waiting' },
      asAdmin,
      'u1',
      NOW,
    );
    const where = whereOf(prisma.repairTicket.findMany);
    expect(where.AND).toContainEqual({ garageId: { in: [GARAGE] } });
    expect(where.AND).toContainEqual({
      repairStatus: { in: [RepairStatus.OPEN, RepairStatus.ASSIGNED] },
      OR: [{ dueAt: null }, { dueAt: { gte: NOW } }],
      outsourcedJobs: {
        none: { state: 'AT_SHOP', expectedAt: { lt: NOW } },
      },
    });
  });
});
