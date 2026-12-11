import { OutsourcedJobState, RepairStatus } from '@prisma/client';
import type { PrismaService } from '../../shared/prisma.service';
import type { MechanicRoster } from './mechanic-roster.service';
import {
  compareOpenTickets,
  currentJob,
  MechanicWorkService,
} from './mechanic-work.service';

// covers: spec 0050 AC-25 (workload overdue and isLead) and AC-26 (open tickets fields, sort,
// current, lastJobDoneAt)

const S = RepairStatus;
const NOW = new Date('2026-12-11T04:00:00.000Z');
const PAST = new Date('2026-12-09T04:00:00.000Z');
const FUTURE = new Date('2026-12-12T04:00:00.000Z');
const service = (prisma: unknown) =>
  new MechanicWorkService(prisma as PrismaService, {} as MechanicRoster);

describe('workload overdue and isLead (AC-25)', () => {
  const shopJob = (expectedAt: Date) => ({
    state: OutsourcedJobState.AT_SHOP,
    expectedAt,
  });
  const ticket = (
    id: string,
    repairStatus: RepairStatus,
    dueAt: Date | null,
    outsourcedJobs: { state: OutsourcedJobState; expectedAt: Date }[] = [],
    garageId = 'g1',
    holds: { expectedAt: Date }[] = [],
  ) => ({
    repairTicket: { id, repairStatus, garageId, dueAt, outsourcedJobs, holds },
  });

  const rows = [
    {
      id: 'm1',
      authUserId: 'u1',
      isLead: true,
      assignable: true,
      garage: null,
      assignments: [
        ticket('late', S.ASSIGNED, PAST),
        ticket('hold', S.ON_HOLD, FUTURE, [], 'g1', [{ expectedAt: PAST }]),
        // Past due but its hold date is still ahead: not late (spec 0049, AC-14)
        ticket('waiting', S.ON_HOLD, PAST, [], 'g1', [{ expectedAt: FUTURE }]),
        ticket('pending', S.PENDING_APPROVAL, PAST),
        ticket('shop', S.OUTSOURCED, FUTURE, [shopJob(PAST)]),
        ticket('fine', S.IN_PROGRESS, FUTURE),
        ticket('nodue', S.ASSIGNED, null),
      ],
    },
    {
      id: 'm2',
      authUserId: 'u2',
      isLead: false,
      assignable: true,
      garage: null,
      assignments: [],
    },
  ];

  it('counts late tickets by isLate: On hold past its hold date and a late outside job count, Pending approval never', async () => {
    const prisma = {
      mechanic: { findMany: jest.fn().mockResolvedValue(rows) },
    };
    const [u1, u2] = await service(prisma).workload(undefined, NOW);
    expect(u1).toMatchObject({ authUserId: 'u1', overdue: 3, isLead: true });
    expect(u2).toMatchObject({ authUserId: 'u2', overdue: 0, isLead: false });
  });

  it('selects dueAt and only the AT_SHOP outside jobs', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    await service({ mechanic: { findMany } }).workload();
    const [args] = findMany.mock.calls[0] as [
      {
        select: {
          assignments: { select: { repairTicket: { select: object } } };
        };
      },
    ];
    expect(args.select.assignments.select.repairTicket.select).toMatchObject({
      dueAt: true,
      outsourcedJobs: { where: { state: OutsourcedJobState.AT_SHOP } },
      holds: { where: { endedAt: null } },
    });
  });

  it('counts only readable tickets for a limited viewer', async () => {
    const prisma = {
      mechanic: {
        findMany: jest.fn().mockResolvedValue([
          {
            ...rows[0],
            assignments: [
              ticket('mine', S.ASSIGNED, PAST, [], 'g1'),
              ticket('away', S.ASSIGNED, PAST, [], 'g2'),
            ],
          },
        ]),
      },
      ticketAssignment: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const [row] = await service(prisma).workload(
      { garages: ['g1'], userId: 'viewer' },
      NOW,
    );
    expect(row).toMatchObject({ overdue: 1, elsewhere: 1 });
  });
});

describe('compareOpenTickets (AC-26)', () => {
  const t = (
    repairNumber: string,
    overdue: boolean,
    dueAt: string | null,
    repairStatus: RepairStatus = S.ASSIGNED,
  ) => ({ repairNumber, overdue, dueAt, repairStatus });

  it('puts overdue first, then due date ascending, no due date last, then workflow order and number', () => {
    const list = [
      t('REP-NODUE', false, null),
      t('REP-LATER', false, '2026-12-14T00:00:00.000Z'),
      t('REP-SOON-B', false, '2026-12-12T00:00:00.000Z', S.FOR_VERIFICATION),
      t('REP-SOON-A', false, '2026-12-12T00:00:00.000Z', S.IN_PROGRESS),
      t('REP-OVER', true, '2026-12-13T00:00:00.000Z'),
      t('REP-OVER-OLD', true, '2026-12-01T00:00:00.000Z'),
    ];
    expect(list.sort(compareOpenTickets).map((x) => x.repairNumber)).toEqual([
      'REP-OVER-OLD',
      'REP-OVER',
      'REP-SOON-A',
      'REP-SOON-B',
      'REP-LATER',
      'REP-NODUE',
    ]);
  });
});

describe('currentJob (AC-26, Value sourcing)', () => {
  const t = (
    id: string,
    repairStatus: RepairStatus,
    statusChangedAt: string,
    assignedAt = '2026-12-01T00:00:00.000Z',
  ) => ({
    id,
    repairNumber: `REP-${id}`,
    repairStatus,
    statusChangedAt: new Date(statusChangedAt),
    vehicle: { plateNumber: `PL ${id}` },
    assignments: [
      { assignedAt: new Date(assignedAt), mechanic: { id: 'm1' } },
      {
        assignedAt: new Date('2026-12-10T23:00:00.000Z'),
        mechanic: { id: 'm2' },
      },
    ],
  });
  const a = t('a', S.IN_PROGRESS, '2026-12-11T00:10:00.000Z');
  const b = t('b', S.IN_PROGRESS, '2026-12-10T00:00:00.000Z');
  const held = t('held', S.ON_HOLD, '2026-12-11T03:00:00.000Z');

  it('prefers the running timer on a readable In progress ticket', () => {
    const timer = {
      repairTicketId: 'b',
      startedAt: new Date('2026-12-11T01:00:00.000Z'),
    };
    expect(currentJob([a, b], 'm1', timer)).toEqual({
      ticketId: 'b',
      repairNumber: 'REP-b',
      plateNumber: 'PL b',
      since: '2026-12-11T01:00:00.000Z',
    });
  });

  it('ignores a timer on an unreadable or not In progress ticket and falls back to the latest start', () => {
    const elsewhere = { repairTicketId: 'x', startedAt: NOW };
    const onHold = { repairTicketId: 'held', startedAt: NOW };
    for (const timer of [elsewhere, onHold, null]) {
      expect(currentJob([b, a, held], 'm1', timer)).toMatchObject({
        ticketId: 'a',
        since: '2026-12-11T00:10:00.000Z',
      });
    }
  });

  it("uses the person's own assignment time when it is later than the status change", () => {
    const late = t(
      'late',
      S.IN_PROGRESS,
      '2026-12-09T00:00:00.000Z',
      '2026-12-11T02:00:00.000Z',
    );
    expect(currentJob([a, late], 'm1', null)).toMatchObject({
      ticketId: 'late',
      since: '2026-12-11T02:00:00.000Z',
    });
  });

  it('is null with no readable In progress ticket', () => {
    expect(currentJob([held], 'm1', null)).toBeNull();
  });
});

describe('openTickets fields, current and lastJobDoneAt (AC-26)', () => {
  const at = new Date('2026-12-10T00:00:00.000Z');
  const ticket = (
    id: string,
    garageId: string,
    repairStatus: RepairStatus,
    dueAt: Date | null,
    extra: Record<string, unknown> = {},
  ) => ({
    id,
    repairNumber: `REP-${id}`,
    repairStatus,
    updatedAt: at,
    statusChangedAt: at,
    garageId,
    dueAt,
    outsourcedJobs: [],
    vehicle: {
      plateNumber: `PL ${id}`,
      make: 'Isuzu',
      model: 'Isuzu Forward FRR',
    },
    garage: { name: garageId },
    issues: [],
    _count: { issues: 0 },
    assignments: [{ assignedAt: at, mechanic: { id: 'm1', name: 'Ana' } }],
    ...extra,
  });

  function setup(viewerOwn: string[] = []) {
    const prisma = {
      mechanic: { findUnique: jest.fn().mockResolvedValue({ id: 'm1' }) },
      ticketAssignment: {
        findMany: jest
          .fn()
          .mockResolvedValue(
            viewerOwn.map((repairTicketId) => ({ repairTicketId })),
          ),
      },
      repairTicket: {
        findMany: jest.fn().mockResolvedValue([
          ticket('nodue', 'g1', S.ASSIGNED, null, {
            issues: [{ description: '[Engine] Overheats: on long trips' }],
            _count: { issues: 3 },
          }),
          ticket('late', 'g1', S.ON_HOLD, PAST, {
            holds: [{ expectedAt: PAST }],
          }),
          ticket('away', 'g2', S.IN_PROGRESS, FUTURE),
          ticket('work', 'g1', S.IN_PROGRESS, FUTURE, {
            vehicle: { plateNumber: 'PL work', make: null, model: '' },
          }),
        ]),
      },
      timeEntry: {
        // A running timer on the unreadable ticket: never shown to a limited viewer
        findFirst: jest
          .fn()
          .mockResolvedValue({ repairTicketId: 'away', startedAt: PAST }),
      },
      auditLog: {
        findFirst: jest.fn().mockResolvedValue({
          createdAt: new Date('2026-12-10T08:40:00.000Z'),
        }),
      },
    };
    return prisma;
  }

  it('answers work, issue count, truck, due state and garage per ticket, in the AC-26 order', async () => {
    const prisma = setup();
    const result = await service(prisma).openTickets('u1', undefined, NOW);
    expect(result.tickets.map((t) => t.id)).toEqual([
      'late',
      'away',
      'work',
      'nodue',
    ]);
    const byId = Object.fromEntries(result.tickets.map((t) => [t.id, t]));
    expect(byId.nodue).toMatchObject({
      work: '[Engine] Overheats: on long trips',
      issueCount: 3,
      vehicleModel: 'Isuzu Forward FRR',
      dueAt: null,
      overdue: false,
      garageId: 'g1',
    });
    expect(byId.late).toMatchObject({
      work: null,
      issueCount: 0,
      dueAt: PAST.toISOString(),
      overdue: true,
    });
    expect(byId.work.vehicleModel).toBeNull();
    expect(result.current).toMatchObject({
      ticketId: 'away',
      since: PAST.toISOString(),
    });
    expect(result.lastJobDoneAt).toBe('2026-12-10T08:40:00.000Z');
  });

  it('selects the first issue by createdAt then id, and the issue count', async () => {
    const prisma = setup();
    await service(prisma).openTickets('u1', undefined, NOW);
    expect(prisma.repairTicket.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          issues: {
            select: { description: true },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: 1,
          },
          _count: { select: { issues: true } },
        }) as unknown,
      }),
    );
  });

  it('works out current from readable tickets only, and keeps the elsewhere count', async () => {
    const prisma = setup();
    const result = await service(prisma).openTickets(
      'u1',
      { garages: ['g1'], userId: 'viewer' },
      NOW,
    );
    expect(result.tickets.map((t) => t.id)).not.toContain('away');
    expect(result.elsewhere).toBe(1);
    // The timer's ticket is unreadable, so the readable In progress ticket stands in
    expect(result.current).toMatchObject({ ticketId: 'work' });
  });

  it('reads the newest own move to For verification with a jsonb containment, no row window', async () => {
    const prisma = setup();
    await service(prisma).openTickets('u1', undefined, NOW);
    expect(prisma.auditLog.findFirst).toHaveBeenCalledWith({
      where: {
        actorUserId: 'u1',
        action: 'STATUS_CHANGE',
        changes: {
          array_contains: [
            { field: 'repairStatus', after: 'FOR_VERIFICATION' },
          ],
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { createdAt: true },
    });
    expect(prisma.timeEntry.findFirst).toHaveBeenCalledWith({
      where: { mechanicId: 'm1', endedAt: null, removedAt: null },
      orderBy: { startedAt: 'desc' },
      select: { repairTicketId: true, startedAt: true },
    });
  });

  it('answers null lastJobDoneAt when they never sent one for verification', async () => {
    const prisma = setup();
    prisma.auditLog.findFirst.mockResolvedValue(null);
    const result = await service(prisma).openTickets('u1', undefined, NOW);
    expect(result.lastJobDoneAt).toBeNull();
  });
});
