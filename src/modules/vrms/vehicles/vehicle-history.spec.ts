import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { UserRole } from '../../../auth/built-in-roles.testing';
import { buildAbility } from '../../../auth/permissions/ability.factory';
import { defaultAbility } from '../../../auth/permissions/permissions.fake';
import { PrismaService } from '../../../shared/prisma.service';
import {
  afterCursor,
  decodeHistoryCursor,
  encodeHistoryCursor,
  mergeHistory,
  type HistoryCursor,
} from './vehicle-history';
import { VehiclesService } from './vehicles.service';

const VEHICLE = '11111111-1111-4111-8111-111111111111';
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const at = (iso: string) => new Date(`2026-11-${iso}Z`);

const person = (sub: string, role: UserRole) => ({
  sub,
  email: `${sub}@welinc.com`,
  name: sub,
  roles: [{ role, system: 'VRMS' }],
  system: 'VRMS',
});
const asAdmin = defaultAbility(person('a', UserRole.ADMIN));
const asChief = defaultAbility(person('c', UserRole.CHIEF_MECHANIC));
const asMechanic = defaultAbility(person('m', UserRole.MECHANIC));
const vehicleManagerOnly = buildAbility('v', new Set(['vehicle.manage']));

describe('truck history cursor and merge (spec 0036)', () => {
  const t1: HistoryCursor = {
    at: at('20T08:00:00'),
    kind: 'ticket',
    id: id(1),
  };
  const c1: HistoryCursor = {
    at: at('20T08:00:00'),
    kind: 'change',
    id: id(9),
  };
  const t2: HistoryCursor = {
    at: at('25T08:00:00'),
    kind: 'ticket',
    id: id(2),
  };
  const c2: HistoryCursor = {
    at: at('22T08:00:00'),
    kind: 'change',
    id: id(3),
  };

  it('orders newest first, a ticket before a change at the same instant', () => {
    const { page, nextCursor } = mergeHistory(
      [
        [t2, t1],
        [c2, c1],
      ],
      10,
    );
    expect(page).toEqual([t2, c2, t1, c1]);
    expect(nextCursor).toBeNull();
  });

  it('keeps the first `limit` and points the cursor at the last one kept', () => {
    const { page, nextCursor } = mergeHistory(
      [
        [t2, t1],
        [c2, c1],
      ],
      2,
    );
    expect(page).toEqual([t2, c2]);
    expect(decodeHistoryCursor(nextCursor!)).toEqual(c2);
  });

  it('round trips a cursor and refuses a broken one', () => {
    expect(decodeHistoryCursor(encodeHistoryCursor(t1))).toEqual(t1);
    expect(() => decodeHistoryCursor('nope')).toThrow(BadRequestException);
    expect(() =>
      decodeHistoryCursor(
        Buffer.from(`${t1.at.toISOString()}|other|${id(1)}`).toString(
          'base64url',
        ),
      ),
    ).toThrow(BadRequestException);
  });

  it('continues each source after the cursor without repeats or gaps', () => {
    // After a ticket: same instant tickets need a smaller id, every change at that instant is next
    expect(afterCursor('ticket', t1)).toEqual({
      OR: [
        { createdAt: { lt: t1.at } },
        { createdAt: t1.at, id: { lt: t1.id } },
      ],
    });
    expect(afterCursor('change', t1)).toEqual({ createdAt: { lte: t1.at } });
    // After a change: no ticket at that instant is left
    expect(afterCursor('ticket', c1)).toEqual({ createdAt: { lt: c1.at } });
    expect(afterCursor('change', c1)).toEqual({
      OR: [
        { createdAt: { lt: c1.at } },
        { createdAt: c1.at, id: { lt: c1.id } },
      ],
    });
  });
});

function ticketRow(n: number, day: string) {
  return {
    id: id(n),
    repairNumber: `REP-${n}`,
    repairStatus: 'CLOSED',
    createdAt: at(day),
    closedAt: at(day),
    isRepeatRepair: n === 1,
    totalCost: new Prisma.Decimal(4500),
    garage: { name: 'Sta. Rosa' },
    issues: [
      {
        description: '[Brakes] Worn pads: squeal',
        resolutionNote: 'Replaced front pads',
        category: { name: 'Brakes' },
      },
    ],
    assignments: [{ mechanic: { name: 'Juan dela Cruz' } }],
  };
}

function changeRow(n: number, day: string) {
  return {
    id: id(n),
    field: 'status',
    before: 'AVAILABLE',
    after: 'IN_REPAIR',
    note: null,
    actorName: 'System',
    createdAt: at(day),
    repairTicket: null,
  };
}

function setup(opts: { assigned?: boolean } = {}) {
  const prisma = {
    vehicle: { findUnique: jest.fn().mockResolvedValue({ id: VEHICLE }) },
    repairTicket: {
      findFirst: jest
        .fn()
        .mockResolvedValue(opts.assigned ? { id: id(7) } : null),
      findMany: jest.fn(),
    },
    vehicleChange: {
      findMany: jest.fn().mockResolvedValue([changeRow(5, '22T08:00:00')]),
    },
  };
  // First call: the page's tickets; second: which of them the caller may read
  prisma.repairTicket.findMany
    .mockResolvedValueOnce([
      ticketRow(1, '25T08:00:00'),
      ticketRow(2, '20T08:00:00'),
    ])
    .mockResolvedValueOnce([{ id: id(1) }]);
  return {
    prisma,
    service: new VehiclesService(prisma as unknown as PrismaService),
  };
}

describe('VehiclesService.history (spec 0036)', () => {
  it('gives a Chief every ticket and change in date order, with names and costs (AC-9, AC-10)', async () => {
    const { service } = setup();
    const res = await service.history(VEHICLE, { view: 'all' }, asAdmin, 'a');
    expect(res.data.map((d) => d.kind)).toEqual(['ticket', 'change', 'ticket']);
    const first = res.data[0] as { ticket: Record<string, unknown> };
    expect(first.ticket).toMatchObject({
      repairNumber: 'REP-1',
      isRepeatRepair: true,
      mechanicNames: ['Juan dela Cruz'],
      totalCost: 4500,
      garageName: 'Sta. Rosa',
      canOpen: true,
      issues: [
        {
          description: '[Brakes] Worn pads: squeal',
          categoryName: 'Brakes',
          resolutionNote: 'Replaced front pads',
        },
      ],
    });
    const third = res.data[2] as { ticket: Record<string, unknown> };
    expect(third.ticket.canOpen).toBe(false);
  });

  it('reads no changes on the repairs view', async () => {
    const { service, prisma } = setup();
    const res = await service.history(VEHICLE, {}, asChief, 'c');
    expect(prisma.vehicleChange.findMany).not.toHaveBeenCalled();
    expect(res.data.every((d) => d.kind === 'ticket')).toBe(true);
  });

  it('a Chief has names but no total without ticket.costs.view', async () => {
    const { service } = setup();
    const res = await service.history(VEHICLE, {}, asChief, 'c');
    const ticket = (res.data[0] as { ticket: Record<string, unknown> }).ticket;
    expect(ticket.mechanicNames).toEqual(['Juan dela Cruz']);
    expect('totalCost' in ticket).toBe(
      asChief.can('ticket.costs.view', 'Permission'),
    );
  });

  it('gives an assigned mechanic repairs only, with no names, costs or changes (AC-12)', async () => {
    const { service, prisma } = setup({ assigned: true });
    const res = await service.history(
      VEHICLE,
      { view: 'all' },
      asMechanic,
      'm',
    );
    const [args] = prisma.repairTicket.findFirst.mock.calls[0] as [
      { where: Record<string, unknown> },
    ];
    expect(args.where).toMatchObject({
      vehicleId: VEHICLE,
      assignments: { some: { mechanic: { is: { authUserId: 'm' } } } },
    });
    expect(prisma.vehicleChange.findMany).not.toHaveBeenCalled();
    for (const item of res.data) {
      expect(item.kind).toBe('ticket');
      const ticket = (item as { ticket: Record<string, unknown> }).ticket;
      expect(ticket).not.toHaveProperty('mechanicNames');
      expect(ticket).not.toHaveProperty('totalCost');
    }
  });

  it('answers 404 to a mechanic with no open ticket on the truck (AC-12)', async () => {
    const { service, prisma } = setup({ assigned: false });
    await expect(service.history(VEHICLE, {}, asMechanic, 'm')).rejects.toThrow(
      NotFoundException,
    );
    expect(prisma.repairTicket.findMany).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown vehicle', async () => {
    const { service, prisma } = setup();
    prisma.vehicle.findUnique.mockResolvedValue(null);
    await expect(service.history(VEHICLE, {}, asAdmin, 'a')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('gives vehicle.manage alone the full shape, without Open ticket', async () => {
    const { service, prisma } = setup();
    const res = await service.history(
      VEHICLE,
      { view: 'all' },
      vehicleManagerOnly,
      'v',
    );
    expect(prisma.vehicleChange.findMany).toHaveBeenCalled();
    const ticket = (res.data[0] as { ticket: Record<string, unknown> }).ticket;
    expect(ticket.mechanicNames).toEqual(['Juan dela Cruz']);
    expect(ticket.canOpen).toBe(false);
  });
});

// covers: spec 0046, AC-23: a limited Chief's truck history
describe('VehiclesService.history for a limited Chief (spec 0046, AC-23)', () => {
  const MARIKINA = 'aaaaaaaa-0000-4000-8000-000000000001';
  const PULILAN = 'aaaaaaaa-0000-4000-8000-000000000002';
  const limitedChief = buildAbility(
    'c',
    new Set(['ticket.view_all', 'ticket.costs.view']),
    [MARIKINA],
  );

  /** The truck's home garage, and whether a readable ticket on it exists. */
  function limitedSetup(home: string, readable: boolean) {
    const ctx = setup();
    ctx.prisma.vehicle.findUnique.mockResolvedValue({
      id: VEHICLE,
      garageId: home,
    });
    ctx.prisma.repairTicket.findFirst.mockResolvedValue(
      readable ? { id: id(1) } : null,
    );
    return ctx;
  }

  it('opens a truck whose home garage is theirs', async () => {
    const { service } = limitedSetup(MARIKINA, false);
    await expect(
      service.history(VEHICLE, {}, limitedChief, 'c'),
    ).resolves.toBeDefined();
  });

  it('opens another garage truck with a ticket they may read', async () => {
    const { service } = limitedSetup(PULILAN, true);
    await expect(
      service.history(VEHICLE, {}, limitedChief, 'c'),
    ).resolves.toBeDefined();
  });

  it('answers 404 for another garage truck with nothing they may read', async () => {
    const { service } = limitedSetup(PULILAN, false);
    await expect(
      service.history(VEHICLE, {}, limitedChief, 'c'),
    ).rejects.toThrow(NotFoundException);
  });

  it('shows rows they can not read without names, costs or a link', async () => {
    const { service } = limitedSetup(MARIKINA, false);
    const res = await service.history(VEHICLE, {}, limitedChief, 'c');
    const [readable, other] = res.data.map(
      (d) => (d as { ticket: Record<string, unknown> }).ticket,
    );
    expect(readable).toMatchObject({
      mechanicNames: ['Juan dela Cruz'],
      canOpen: true,
    });
    expect(readable).toHaveProperty('totalCost');
    expect(other).not.toHaveProperty('mechanicNames');
    expect(other).not.toHaveProperty('totalCost');
    expect(other.canOpen).toBe(false);
  });
});
