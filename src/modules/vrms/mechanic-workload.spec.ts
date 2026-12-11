import { buildAbility } from '../../auth/permissions/ability.factory';
import { FakeSettings } from '../../settings/settings.fake';
import { RepairStatus } from '@prisma/client';
import { PrismaService } from '../../shared/prisma.service';
import { MechanicRoster } from './mechanic-roster.service';
import { MechanicWorkService } from './mechanic-work.service';
import { ConfigService } from './config/config.service';
import { isOccupied, openStatusRank, workloadOf } from './mechanic-workload';
import { OPEN_STATUSES } from './ticket-statuses';

// Feature 57: the Occupied rule, the workload counts and the two Users page reads.

const S = RepairStatus;

describe('workloadOf', () => {
  it('counts every open status, zeros included', () => {
    const w = workloadOf([S.ASSIGNED, S.ASSIGNED, S.IN_PROGRESS]);
    expect(w.total).toBe(3);
    expect(Object.keys(w.byStatus)).toEqual(OPEN_STATUSES);
    expect(w.byStatus.ASSIGNED).toBe(2);
    expect(w.byStatus.IN_PROGRESS).toBe(1);
    expect(w.byStatus.ON_HOLD).toBe(0);
    expect(w.occupied).toBe(true);
  });

  it('is free with no In Progress ticket, even with other open work', () => {
    expect(workloadOf([S.ASSIGNED, S.FOR_VERIFICATION]).occupied).toBe(false);
    expect(workloadOf([])).toMatchObject({ total: 0, occupied: false });
  });

  it('ignores finished statuses', () => {
    expect(workloadOf([S.CLOSED, S.CANCELLED]).total).toBe(0);
  });

  it('isOccupied matches only In Progress', () => {
    expect(isOccupied([S.ON_HOLD])).toBe(false);
    expect(isOccupied([S.ON_HOLD, S.IN_PROGRESS])).toBe(true);
  });

  it('ranks open statuses in workflow order and finished ones last', () => {
    expect(openStatusRank(S.ASSIGNED)).toBeLessThan(
      openStatusRank(S.FOR_VERIFICATION),
    );
    expect(openStatusRank(S.CLOSED)).toBe(OPEN_STATUSES.length);
  });
});

describe('MechanicWorkService workload and openTickets', () => {
  function service(prisma: unknown) {
    return new MechanicWorkService(
      prisma as PrismaService,
      {} as MechanicRoster,
    );
  }

  it('returns one row per mechanic, keyed by auth user id', async () => {
    const prisma = {
      mechanic: {
        findMany: jest.fn().mockResolvedValue([
          {
            authUserId: 'u1',
            assignments: [{ repairTicket: { repairStatus: S.IN_PROGRESS } }],
          },
          { authUserId: 'u2', assignments: [] },
        ]),
      },
    };
    const rows = await service(prisma).workload();
    expect(rows).toEqual([
      expect.objectContaining({ authUserId: 'u1', total: 1, occupied: true }),
      expect.objectContaining({ authUserId: 'u2', total: 0, occupied: false }),
    ]);
  });

  it('answers an empty list for a person with no mechanic row', async () => {
    const prisma = {
      mechanic: { findUnique: jest.fn().mockResolvedValue(null) },
      repairTicket: { findMany: jest.fn() },
    };
    await expect(service(prisma).openTickets('u9')).resolves.toEqual({
      mechanicId: null,
      tickets: [],
      elsewhere: 0,
      current: null,
      lastJobDoneAt: null,
    });
    expect(prisma.repairTicket.findMany).not.toHaveBeenCalled();
  });

  it('lists open tickets in workflow order with every mechanic on each', async () => {
    const updatedAt = new Date('2026-11-03T02:00:00.000Z');
    const ticket = (id: string, repairStatus: RepairStatus) => ({
      id,
      repairNumber: `REP-${id}`,
      repairStatus,
      updatedAt,
      statusChangedAt: updatedAt,
      garageId: 'g1',
      dueAt: null,
      outsourcedJobs: [],
      vehicle: { plateNumber: 'ABC 1234', make: 'Isuzu', model: 'Elf NKR' },
      garage: { name: 'Marikina' },
      issues: [{ description: '[Brakes] Worn pads: squeal' }],
      _count: { issues: 3 },
      assignments: [
        { assignedAt: updatedAt, mechanic: { id: 'm1', name: 'Ana' } },
        { assignedAt: updatedAt, mechanic: { id: 'm2', name: 'Ben' } },
      ],
    });
    const prisma = {
      mechanic: { findUnique: jest.fn().mockResolvedValue({ id: 'm1' }) },
      repairTicket: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            ticket('t1', S.FOR_VERIFICATION),
            ticket('t2', S.IN_PROGRESS),
          ]),
      },
      timeEntry: { findFirst: jest.fn().mockResolvedValue(null) },
      auditLog: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const result = await service(prisma).openTickets('u1');
    expect(result.mechanicId).toBe('m1');
    expect(result.tickets.map((t) => t.id)).toEqual(['t2', 't1']);
    expect(result.tickets[0]).toEqual({
      id: 't2',
      repairNumber: 'REP-t2',
      repairStatus: S.IN_PROGRESS,
      updatedAt: updatedAt.toISOString(),
      plateNumber: 'ABC 1234',
      garageName: 'Marikina',
      mechanics: [
        { id: 'm1', name: 'Ana' },
        { id: 'm2', name: 'Ben' },
      ],
      work: '[Brakes] Worn pads: squeal',
      issueCount: 3,
      vehicleModel: 'Isuzu Elf NKR',
      dueAt: null,
      overdue: false,
      garageId: 'g1',
    });
    expect(prisma.repairTicket.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          repairStatus: { in: OPEN_STATUSES },
          assignments: { some: { mechanicId: 'm1' } },
        },
      }),
    );
  });
});

describe('MechanicWorkService.workload scope', () => {
  const service = (prisma: unknown) =>
    new MechanicWorkService(prisma as PrismaService, {} as MechanicRoster);

  it('reads every mechanic row, so a person who left still shows what they hold', async () => {
    const findMany = jest
      .fn<Promise<unknown[]>, [Record<string, unknown>]>()
      .mockResolvedValue([]);
    await service({ mechanic: { findMany } }).workload();
    const [args] = findMany.mock.calls[0];
    expect(args).not.toHaveProperty('where');
  });

  it('counts only tickets in an open status', async () => {
    const findMany = jest
      .fn<Promise<unknown[]>, [Record<string, unknown>]>()
      .mockResolvedValue([]);
    await service({ mechanic: { findMany } }).workload();
    const [args] = findMany.mock.calls[0] as [
      {
        select: {
          assignments: { where: { repairTicket: { repairStatus: unknown } } };
        };
      },
    ];
    expect(args.select.assignments.where.repairTicket.repairStatus).toEqual({
      in: OPEN_STATUSES,
    });
  });

  it('is Free with open work that is only on hold or waiting for verification', async () => {
    const prisma = {
      mechanic: {
        findMany: jest.fn().mockResolvedValue([
          {
            authUserId: 'u1',
            assignments: [
              { repairTicket: { repairStatus: S.ON_HOLD } },
              { repairTicket: { repairStatus: S.FOR_VERIFICATION } },
            ],
          },
        ]),
      },
    };
    const [row] = await service(prisma).workload();
    expect(row).toMatchObject({ total: 2, occupied: false });
    expect(row.byStatus.ON_HOLD).toBe(1);
    expect(row.byStatus.FOR_VERIFICATION).toBe(1);
  });
});

describe('MechanicWorkService.openTickets order', () => {
  // Spec 0050, AC-26: with no due dates, workflow order, then ticket number
  it('breaks a tie in status on the ticket number', async () => {
    const at = new Date('2026-11-03T02:00:00.000Z');
    const t = (repairNumber: string, repairStatus: RepairStatus) => ({
      id: repairNumber,
      repairNumber,
      repairStatus,
      updatedAt: at,
      statusChangedAt: at,
      garageId: 'g1',
      dueAt: null,
      outsourcedJobs: [],
      vehicle: { plateNumber: 'ABC 1234', make: null, model: 'Elf' },
      garage: { name: 'Marikina' },
      issues: [],
      _count: { issues: 0 },
      assignments: [{ assignedAt: at, mechanic: { id: 'm1', name: 'Ana' } }],
    });
    const prisma = {
      mechanic: { findUnique: jest.fn().mockResolvedValue({ id: 'm1' }) },
      repairTicket: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            t('REP-3', S.ASSIGNED),
            t('REP-1', S.ASSIGNED),
            t('REP-2', S.IN_PROGRESS),
          ]),
      },
      timeEntry: { findFirst: jest.fn().mockResolvedValue(null) },
      auditLog: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const service = new MechanicWorkService(
      prisma as unknown as PrismaService,
      {} as MechanicRoster,
    );
    const { tickets } = await service.openTickets('u1');
    expect(tickets.map((x) => x.id)).toEqual(['REP-1', 'REP-3', 'REP-2']);
  });
});

describe('the picker and the Users page share one Occupied rule', () => {
  it('flags busy only for In Progress, never for on hold or waiting for verification', async () => {
    const prisma = {
      mechanic: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'm1',
            name: 'Ana',
            authUserId: 'u1',
            email: 'a@x.com',
            assignments: [
              { repairTicket: { repairStatus: S.ON_HOLD } },
              { repairTicket: { repairStatus: S.FOR_VERIFICATION } },
            ],
          },
        ]),
      },
    };
    const rows = await new ConfigService(
      prisma as unknown as PrismaService,
      new FakeSettings(),
    ).listAvailableMechanics(buildAbility('chief', new Set(['ticket.assign'])));
    expect(rows[0]).toMatchObject({ openCount: 2, busy: false });
    expect(isOccupied([S.ON_HOLD, S.FOR_VERIFICATION])).toBe(false);
  });
});

// Spec 0022, AC-2: the Team section's roster read
describe('MechanicWorkService.listRoster', () => {
  const service = (rows: unknown[]) =>
    new MechanicWorkService(
      {
        mechanic: { findMany: jest.fn().mockResolvedValue(rows) },
      } as unknown as PrismaService,
      {} as MechanicRoster,
    );
  const person = (
    authUserId: string,
    isActive: boolean,
    statuses: RepairStatus[],
  ) => ({
    id: `m-${authUserId}`,
    authUserId,
    name: `Name ${authUserId}`,
    email: `${authUserId}@welinc.com`,
    isActive,
    role: null as string | null,
    isLead: false,
    assignable: true,
    assignments: statuses.map((repairStatus) => ({
      repairTicket: { repairStatus },
    })),
  });

  it('keeps every active person and an inactive one only while they hold open work', async () => {
    const rows = await service([
      person('active-free', true, []),
      person('gone-holding', false, [S.ON_HOLD]),
      person('gone-empty', false, []),
    ]).listRoster();
    expect(rows.map((r) => r.authUserId)).toEqual([
      'active-free',
      'gone-holding',
    ]);
  });

  it('answers each row with its name, email, flags and the shared Occupied rule', async () => {
    const [row] = await service([
      person('u1', true, [S.IN_PROGRESS, S.ASSIGNED]),
    ]).listRoster();
    expect(row).toEqual({
      authUserId: 'u1',
      mechanicId: 'm-u1',
      name: 'Name u1',
      email: 'u1@welinc.com',
      role: null,
      isLead: false,
      assignable: true,
      isActive: true,
      occupied: true,
      total: 2,
      byStatus: Object.fromEntries(
        OPEN_STATUSES.map((s) => [
          s,
          s === S.IN_PROGRESS || s === S.ASSIGNED ? 1 : 0,
        ]),
      ),
      elsewhere: 0,
    });
  });

  // covers: suite spec 0018 child 0002 AC-34 (the lead mark comes from ticket.verify, not the code)
  it('passes the stored role and the lead flag through, custom roles included', async () => {
    const rows = await service([
      { ...person('chief', true, []), role: 'CHIEF_MECHANIC', isLead: true },
      { ...person('lead', true, []), role: 'C_NIGHT_LEAD', isLead: true },
      { ...person('new', true, []), role: null },
    ]).listRoster();
    expect(rows.map((r) => [r.role, r.isLead])).toEqual([
      ['CHIEF_MECHANIC', true],
      ['C_NIGHT_LEAD', true],
      [null, false],
    ]);
  });
});

// covers: spec 0046 AC-16 (a limited viewer's Team: their garages' people, other garages' jobs as a count)
describe('MechanicWorkService.listRoster for a limited viewer', () => {
  const MARIKINA = 'g-marikina';
  const PULILAN = 'g-pulilan';
  const viewer = { garages: [MARIKINA], userId: 'chief' };
  const service = (rows: unknown[], own: string[] = []) =>
    new MechanicWorkService(
      {
        mechanic: { findMany: jest.fn().mockResolvedValue(rows) },
        ticketAssignment: {
          findMany: jest
            .fn()
            .mockResolvedValue(
              own.map((repairTicketId) => ({ repairTicketId })),
            ),
        },
      } as unknown as PrismaService,
      {} as MechanicRoster,
    );
  const person = (
    authUserId: string,
    home: string | null,
    tickets: { id: string; garageId: string; status?: RepairStatus }[],
  ) => ({
    id: `m-${authUserId}`,
    authUserId,
    name: `Name ${authUserId}`,
    email: null,
    isActive: true,
    role: null,
    isLead: false,
    assignable: true,
    garage: home ? { id: home, name: home } : null,
    assignments: tickets.map((t) => ({
      repairTicket: {
        id: t.id,
        garageId: t.garageId,
        repairStatus: t.status ?? S.ASSIGNED,
      },
    })),
  });

  it('keeps people at home in the viewer garage, with no home garage, or on its open tickets', async () => {
    const rows = await service([
      person('home', MARIKINA, []),
      person('floating', null, []),
      person('borrowed', PULILAN, [{ id: 't1', garageId: MARIKINA }]),
      person('away', PULILAN, [{ id: 't2', garageId: PULILAN }]),
    ]).listRoster(viewer);
    expect(rows.map((r) => r.authUserId)).toEqual([
      'home',
      'floating',
      'borrowed',
    ]);
  });

  it('counts only readable tickets and puts the rest in elsewhere', async () => {
    const [row] = await service(
      [
        person('juan', MARIKINA, [
          { id: 't1', garageId: MARIKINA, status: S.IN_PROGRESS },
          { id: 't2', garageId: PULILAN, status: S.IN_PROGRESS },
          { id: 't3', garageId: PULILAN },
        ]),
      ],
      ['t3'],
    ).listRoster(viewer);
    expect(row).toMatchObject({ total: 2, elsewhere: 1, occupied: true });
  });
});
