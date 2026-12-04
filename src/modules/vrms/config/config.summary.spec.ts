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
    model: 'Isuzu',
    status: 'AVAILABLE',
    odometer: 5120,
    vehicleType: { id: 't1', name: '6 wheeler' },
  };
  function setup(
    over: {
      vehicle?: unknown;
      driver?: unknown;
      waiting?: boolean;
      closed?: unknown[];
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
          .mockResolvedValueOnce({ driver: over.driver })
          .mockResolvedValueOnce(null),
        // Spec 0036, AC-14: the truck's closed tickets in the window
        findMany: jest.fn().mockResolvedValue(over.closed ?? []),
      },
      retirementRequest: {
        findFirst: jest
          .fn()
          .mockResolvedValue(over.waiting ? { id: 'r1' } : null),
      },
    };
    return new ConfigService(
      prisma as unknown as PrismaService,
      new FakeSettings(),
    );
  }

  it('answers 404 for an unknown or inactive truck', async () => {
    await expect(
      setup({ vehicle: null }).vehicleSummary('v1'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('returns the facts with the last driver when still active', async () => {
    const driver = {
      id: 'd1',
      name: 'Ana',
      licenseNumber: 'A01-23-456789',
      isActive: true,
      deletedAt: null,
    };
    const out = await setup({ driver }).vehicleSummary('v1');
    expect(out.lastOdometer).toBe(5000);
    expect(out.lastDriver).toEqual({
      id: 'd1',
      name: 'Ana',
      licenseNumber: 'A01-23-456789',
    });
    expect(out.openTicket).toBeNull();
    expect(out.type).toEqual({ id: 't1', name: '6 wheeler' });
    // Spec 0029 (child 0005), AC-31 and AC-28
    expect(out.vmmsOdometer).toBe(5120);
    expect(out.retirementPending).toBe(false);
  });

  it('says when the truck waits on VMMS to decide its retirement (child 0005, AC-28)', async () => {
    expect(
      (await setup({ waiting: true }).vehicleSummary('v1')).retirementPending,
    ).toBe(true);
  });

  it('lists a category that reached the repeat count in the window (spec 0036, AC-14)', async () => {
    const brakes = { id: 'c1', name: 'Brakes' };
    const closed = [1, 2, 3].map((n) => ({
      id: `t${n}`,
      repairNumber: `REP-${n}`,
      closedAt: new Date(`2026-11-0${n}T00:00:00Z`),
      issues: [{ category: brakes }],
    }));
    const out = await setup({ closed }).vehicleSummary('v1');
    expect(out.repeatWindowDays).toBe(90);
    expect(out.recurringIssues).toEqual([
      {
        categoryId: 'c1',
        categoryName: 'Brakes',
        count: 3,
        lastRepairNumber: 'REP-3',
        lastClosedAt: new Date('2026-11-03T00:00:00Z'),
      },
    ]);
  });

  it('drops the last driver when they are now inactive', async () => {
    const driver = {
      id: 'd1',
      name: 'Ana',
      licenseNumber: 'x',
      isActive: false,
      deletedAt: null,
    };
    expect(
      (await setup({ driver }).vehicleSummary('v1')).lastDriver,
    ).toBeNull();
  });
});
