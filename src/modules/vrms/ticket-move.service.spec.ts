import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { RepairStatus } from '@prisma/client';
import { UserRole } from '../../auth/built-in-roles.testing';
import { buildAbility } from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import { defaultAbility } from '../../auth/permissions/permissions.fake';
import { PrismaService } from '../../shared/prisma.service';
import { FakeNotifications } from '../notifications/notifications.fake';
import { applyStatusMove } from './apply-status-move';
import { TicketMoveService } from './ticket-move.service';
import { fakeTimeEntries } from './time-log/time-entries.fake';

// covers: spec 0046 AC-17 and AC-18 (the move to another garage)

jest.mock('./apply-status-move', () => ({
  ...jest.requireActual<object>('./apply-status-move'),
  applyStatusMove: jest.fn().mockResolvedValue([]),
}));

const MARIKINA = 'aaaaaaaa-0000-4000-8000-000000000001';
const PULILAN = 'aaaaaaaa-0000-4000-8000-000000000002';
const LOADED = new Date('2026-12-03T01:00:00.000Z');
const AT = LOADED.toISOString();

const admin = {
  sub: '00000000-0000-4000-8000-000000000010',
  email: 'vrms.admin@welinc.com',
  name: 'Victor Ramos',
  roles: [{ role: UserRole.ADMIN, system: 'VRMS' }],
  system: 'VRMS',
};
const CHIEF = {
  sub: '00000000-0000-4000-8000-000000000020',
  email: 'chief@welinc.com',
  name: 'Ramon Dizon',
  roles: [{ role: UserRole.CHIEF_MECHANIC, system: 'VRMS' }],
  system: 'VRMS',
};
const chiefKeys = new Set<PermissionKey>([
  'ticket.view_all',
  'ticket.assign',
  'ticket.work',
]);

const ANA = { id: 'm1', name: 'Ana', authUserId: 'u-ana', isActive: true };
const BEN = { id: 'm2', name: 'Ben', authUserId: 'u-ben', isActive: true };

function setup(
  over: Record<string, unknown> = {},
  garage: { id: string; name: string } | null = {
    id: PULILAN,
    name: 'Pulilan',
  },
) {
  const row = {
    id: 't1',
    repairNumber: 'REP-7',
    repairStatus: RepairStatus.IN_PROGRESS,
    updatedAt: LOADED,
    vehicleId: 'v1',
    garageId: MARIKINA,
    garage: { id: MARIKINA, name: 'Marikina' },
    assignments: [ANA, BEN].map((m) => ({ mechanicId: m.id, mechanic: m })),
    ...over,
  };
  const tx = {
    timeEntry: fakeTimeEntries(),
    repairTicket: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({
        ...row,
        garageId: garage?.id,
        garage,
        assignments: [],
      }),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    ticketAssignment: { deleteMany: jest.fn().mockResolvedValue({ count: 2 }) },
    transferRequest: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  const prisma = {
    repairTicket: { findUnique: jest.fn().mockResolvedValue(row) },
    garage: { findFirst: jest.fn().mockResolvedValue(garage) },
    $transaction: jest.fn((run: (c: typeof tx) => unknown) => run(tx)),
  };
  const notes = new FakeNotifications();
  const service = new TicketMoveService(
    prisma as unknown as PrismaService,
    notes.asService(),
  );
  return { service, tx, prisma, notes };
}

const body = (over: Record<string, unknown> = {}) => ({
  garageId: PULILAN,
  reason: 'The truck is parked at Pulilan',
  keepMechanics: true,
  lastUpdatedAt: AT,
  ...over,
});
type AuditCall = [
  { data: { action: string; changes: unknown; note: unknown } },
];
const audits = (tx: { auditLog: { create: jest.Mock } }) =>
  (tx.auditLog.create.mock.calls as AuditCall[]).map(([c]) => c.data);

describe('TicketMoveService (spec 0046, AC-17, AC-18)', () => {
  beforeEach(() => jest.mocked(applyStatusMove).mockClear());

  it('keeps the mechanics: sets the garage, writes GARAGE_CHANGE with the reason, notifies', async () => {
    const { service, tx, notes } = setup();
    const out = await service.move('t1', body(), admin, defaultAbility(admin));
    expect(out).toEqual({
      id: 't1',
      repairNumber: 'REP-7',
      garage: { id: PULILAN, name: 'Pulilan' },
      canOpen: true,
    });
    const update = tx.repairTicket.updateMany.mock.calls[0] as [
      { data: { garageId: unknown } },
    ];
    expect(update[0].data.garageId).toBe(PULILAN);
    expect(audits(tx)).toEqual([
      expect.objectContaining({
        action: 'GARAGE_CHANGE',
        note: 'The truck is parked at Pulilan',
        changes: [{ field: 'garage', before: 'Marikina', after: 'Pulilan' }],
      }),
    ]);
    expect(tx.ticketAssignment.deleteMany).not.toHaveBeenCalled();
    expect(notes.calls[0].events.map((e) => e.type)).toEqual([
      'ticket.moved_garage',
    ]);
  });

  it('takes the mechanics off: assignments go, clocks stop, they hear of it', async () => {
    const { service, tx, notes } = setup();
    await service.move(
      't1',
      body({ keepMechanics: false }),
      admin,
      defaultAbility(admin),
    );
    expect(tx.ticketAssignment.deleteMany).toHaveBeenCalledWith({
      where: { repairTicketId: 't1', mechanicId: { in: ['m1', 'm2'] } },
    });
    expect(audits(tx).map((a) => a.action)).toEqual([
      'GARAGE_CHANGE',
      'MECHANIC_UNASSIGNED',
    ]);
    expect(applyStatusMove).not.toHaveBeenCalled();
    expect(notes.calls[0].events.map((e) => e.type)).toEqual([
      'ticket.moved_garage',
      'ticket.unassigned',
    ]);
  });

  it('sends an Assigned ticket back to Open when its mechanics come off', async () => {
    const { service } = setup({ repairStatus: RepairStatus.ASSIGNED });
    await service.move(
      't1',
      body({ keepMechanics: false }),
      admin,
      defaultAbility(admin),
    );
    const move = jest.mocked(applyStatusMove).mock.calls[0][2];
    expect(move.id).toBe('M2');
  });

  it('refuses a stale ticket with 409 and writes nothing', async () => {
    const { service, prisma } = setup();
    await expect(
      service.move(
        't1',
        body({ lastUpdatedAt: '2026-12-03T00:00:00.000Z' }),
        admin,
        defaultAbility(admin),
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    RepairStatus.FOR_VERIFICATION,
    RepairStatus.OUTSOURCED,
    RepairStatus.PENDING_APPROVAL,
    RepairStatus.CLOSED,
    RepairStatus.CANCELLED,
  ])('refuses a %s ticket with CANT_MOVE_NOW', async (status) => {
    const { service, prisma } = setup({ repairStatus: status });
    const err = await service
      .move('t1', body(), admin, defaultAbility(admin))
      .catch((e: ConflictException) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({
      code: 'CANT_MOVE_NOW',
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses the same garage and an inactive garage with 400', async () => {
    const same = setup();
    await expect(
      same.service.move(
        't1',
        body({ garageId: MARIKINA }),
        admin,
        defaultAbility(admin),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    const gone = setup({}, null);
    await expect(
      gone.service.move('t1', body(), admin, defaultAbility(admin)),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses a Chief borrowed on a ticket of another garage', async () => {
    const { service, prisma } = setup({
      garageId: PULILAN,
      garage: { id: PULILAN, name: 'Pulilan' },
      assignments: [
        {
          mechanicId: 'm9',
          mechanic: {
            id: 'm9',
            name: 'Ramon',
            authUserId: CHIEF.sub,
            isActive: true,
          },
        },
      ],
    });
    const ability = buildAbility(CHIEF.sub, chiefKeys, [MARIKINA]);
    await expect(
      service.move('t1', body({ garageId: MARIKINA }), CHIEF, ability),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('tells a limited Chief who moves a ticket out that they can no longer open it', async () => {
    const { service } = setup();
    const ability = buildAbility(CHIEF.sub, chiefKeys, [MARIKINA]);
    const out = await service.move('t1', body(), CHIEF, ability);
    expect(out.canOpen).toBe(false);
  });
});
