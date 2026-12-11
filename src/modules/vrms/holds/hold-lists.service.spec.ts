import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { HoldDecision, Prisma } from '@prisma/client';
import { buildAbility } from '../../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../../auth/permissions/catalog';
import type { PrismaService } from '../../../shared/prisma.service';
import { HoldListsService } from './hold-lists.service';

// covers: spec 0049 AC-18 (the offered hold part lines), AC-23 (the holds to decide)

const NOW = new Date('2026-12-10T02:00:00.000Z');
const at = (h: number) => new Date(NOW.getTime() + h * 3_600_000);
const CHIEF = '00000000-0000-4000-8000-0000000000c1';
const GARAGE = '00000000-0000-4000-8000-0000000000a1';

const chiefAbility = (garages: string[] | null = [GARAGE]) =>
  buildAbility(
    CHIEF,
    new Set<PermissionKey>([
      'ticket.view',
      'ticket.view_all',
      'ticket.hold.approve',
    ]),
    garages,
  );

const part = {
  id: 'p1',
  holdId: 'h1',
  name: 'Clutch kit',
  quantity: 1,
  supplier: 'Manila Parts',
};

function setup(rows: unknown[] = [], ticket: unknown = null) {
  const prisma = {
    repairTicket: { findUnique: jest.fn().mockResolvedValue(ticket) },
    ticketHold: {
      findMany: jest.fn((args: Prisma.TicketHoldFindManyArgs) =>
        Promise.resolve(args && rows),
      ),
    },
    ticketHoldPart: {
      findMany: jest.fn((args: Prisma.TicketHoldPartFindManyArgs) =>
        Promise.resolve(args && [part]),
      ),
    },
  };
  return {
    prisma,
    service: new HoldListsService(prisma as unknown as PrismaService),
  };
}

const row = (over: Record<string, unknown> = {}) => ({
  id: 'h1',
  repairTicketId: 't1',
  reasonName: 'Waiting for parts',
  requestedByName: 'Jun Reyes',
  startedAt: at(-30),
  endedAt: null,
  expectedAt: at(10),
  reason: { code: 'parts' },
  repairTicket: { vehicle: { plateNumber: 'NBT 6340' } },
  parts: [part],
  ...over,
});

describe('HoldListsService.toDecide (spec 0049, AC-23)', () => {
  it('asks only for undecided holds, never the caller own, in the caller garages, oldest first', async () => {
    const { service, prisma } = setup();
    await service.toDecide(chiefAbility(), GARAGE, NOW);
    const args = prisma.ticketHold.findMany.mock.calls[0][0];
    const where = args.where ?? {};
    expect(where.decision).toBe(HoldDecision.PENDING);
    expect(where.requestedByUserId).toEqual({ not: CHIEF });
    // No endedAt condition: an ended undecided hold still waits for a decision
    expect(where).not.toHaveProperty('endedAt');
    expect(JSON.stringify(where.repairTicket)).toContain(GARAGE);
    expect(args.orderBy).toEqual([{ startedAt: 'asc' }, { id: 'asc' }]);
  });

  it('answers the shape the phone reads, an ended hold included', async () => {
    const ended = row({
      id: 'h2',
      endedAt: at(-2),
      expectedAt: at(-5),
      reason: { code: null },
      parts: [],
    });
    const { service } = setup([row(), ended]);
    const out = await service.toDecide(chiefAbility(), undefined, NOW);
    expect(out[0]).toEqual({
      holdId: 'h1',
      ticketId: 't1',
      plate: 'NBT 6340',
      reasonName: 'Waiting for parts',
      reasonCode: 'parts',
      requestedByName: 'Jun Reyes',
      startedAt: at(-30).toISOString(),
      endedAt: null,
      expectedAt: at(10).toISOString(),
      late: false,
      parts: [part],
    });
    // Ended after its expected date: late, judged at the end, not now
    expect(out[1]).toMatchObject({
      holdId: 'h2',
      endedAt: at(-2).toISOString(),
      reasonCode: null,
      late: true,
      parts: [],
    });
  });

  it('judges an ended hold late by its end, not by now', async () => {
    const { service } = setup([row({ endedAt: at(-6), expectedAt: at(-5) })]);
    const [out] = await service.toDecide(chiefAbility(), undefined, NOW);
    expect(out.late).toBe(false);
  });

  it('answers nothing, without a query, to a caller who approves no holds', async () => {
    const { service, prisma } = setup([row()]);
    const mechanic = buildAbility(
      CHIEF,
      new Set<PermissionKey>(['ticket.view', 'ticket.work']),
      [GARAGE],
    );
    await expect(service.toDecide(mechanic, undefined, NOW)).resolves.toEqual(
      [],
    );
    expect(prisma.ticketHold.findMany).not.toHaveBeenCalled();
  });
});

describe('HoldListsService.partsToAdd (spec 0049, AC-18)', () => {
  const ticket = {
    id: 't1',
    garageId: GARAGE,
    garage: { name: 'Main' },
    assignments: [],
  };

  it('lists the offered lines of a ticket the caller may read', async () => {
    const { service, prisma } = setup([], ticket);
    await expect(service.partsToAdd('t1', chiefAbility())).resolves.toEqual([
      part,
    ]);
    const where = prisma.ticketHoldPart.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({
      addedAt: null,
      dismissedAt: null,
      hold: {
        repairTicketId: 't1',
        decision: { not: HoldDecision.REJECTED },
      },
    });
  });

  it('answers 404 for a missing ticket and 403 outside the caller garages', async () => {
    await expect(
      setup().service.partsToAdd('nope', chiefAbility()),
    ).rejects.toBeInstanceOf(NotFoundException);
    const other = ['00000000-0000-4000-8000-0000000000b2'];
    await expect(
      setup([], ticket).service.partsToAdd('t1', chiefAbility(other)),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
