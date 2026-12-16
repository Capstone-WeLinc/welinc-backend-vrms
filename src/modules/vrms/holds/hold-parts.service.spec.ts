import type { HttpException } from '@nestjs/common';
import { RepairStatus } from '@prisma/client';
import { UserRole } from '../../../auth/built-in-roles.testing';
import { defaultAbility } from '../../../auth/permissions/permissions.fake';
import type { PrismaService } from '../../../shared/prisma.service';
import type { RepairsService } from '../repairs.service';
import { HoldPartsService } from './hold-parts.service';

// covers: spec 0049 AC-18 (hold parts become cost lines under the costs save's rules)

const person = (sub: string, name: string, role: string) => ({
  sub,
  email: `${name.split(' ')[0].toLowerCase()}@welinc.com`,
  name,
  roles: [{ role, system: 'VRMS' }],
  system: 'VRMS',
});
// ticket.costs.edit is the Admin's by default
const admin = person(
  '00000000-0000-4000-8000-000000000003',
  'Rosa Admin',
  UserRole.ADMIN,
);
const mechanic = person(
  '00000000-0000-4000-8000-000000000001',
  'Jun Reyes',
  UserRole.MECHANIC,
);

const UPDATED = new Date('2026-12-10T00:00:00.000Z');
const STAMP = UPDATED.toISOString();
const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';

const refusal = (call: Promise<unknown>): Promise<HttpException> =>
  call.then(
    () => {
      throw new Error('expected a refusal');
    },
    (error: HttpException) => error,
  );

type Opts = {
  status?: RepairStatus;
  isUnlocked?: boolean;
  isLumpSum?: boolean;
  offered?: { id: string; name: string; partId?: string | null }[];
  takeCount?: number;
  partCount?: number;
};

function setup(opts: Opts = {}) {
  const ticket = {
    id: 't1',
    repairStatus: opts.status ?? RepairStatus.FOR_VERIFICATION,
    updatedAt: UPDATED,
    garageId: 'g1',
    isUnlocked: opts.isUnlocked ?? false,
    unlockReason: opts.isUnlocked ? 'Missed a part' : null,
    isLumpSum: opts.isLumpSum ?? false,
    partsCost: 500,
    laborCost: 300,
    outsourcedCost: null,
    totalCost: 800,
    repairParts: [{ subtotal: 500 }],
    assignments: [],
  };
  const audit: { action: string; changes: unknown; note: unknown }[] = [];
  const ticketWrites: Record<string, unknown>[] = [];
  const partWrites: { where: unknown; data: unknown }[] = [];
  const createdParts: Record<string, unknown>[] = [];
  const tx = {
    repairTicket: {
      updateMany: jest.fn((args: { data: Record<string, unknown> }) => {
        ticketWrites.push(args.data);
        return Promise.resolve({ count: opts.takeCount ?? 1 });
      }),
    },
    repairPart: {
      create: jest.fn((args: { data: Record<string, unknown> }) => {
        createdParts.push(args.data);
        return Promise.resolve({ id: `rp-${createdParts.length}` });
      }),
    },
    ticketHoldPart: {
      updateMany: jest.fn((args: { where: unknown; data: unknown }) => {
        partWrites.push(args);
        const where = args.where as { id: string | { in: string[] } };
        const n = typeof where.id === 'string' ? 1 : where.id.in.length;
        return Promise.resolve({ count: opts.partCount ?? n });
      }),
    },
    auditLog: {
      create: jest.fn(
        (args: {
          data: { action: string; changes: unknown; note: unknown };
        }) => {
          audit.push(args.data);
          return Promise.resolve({});
        },
      ),
    },
  };
  const prisma = {
    repairTicket: {
      findUnique: jest.fn(() => Promise.resolve(ticket)),
      findUniqueOrThrow: jest.fn(() => Promise.resolve(ticket)),
    },
    ticketHoldPart: {
      findMany: jest.fn(() =>
        Promise.resolve(
          opts.offered ?? [
            { id: P1, name: 'Brake pads', partId: 'p-pads' },
            { id: P2, name: 'Rotor', partId: null },
          ],
        ),
      ),
    },
    $transaction: jest.fn((run: (t: typeof tx) => unknown) => run(tx)),
  };
  const repairs = {
    present: jest.fn(() => Promise.resolve({ id: 't1' })),
  } as unknown as RepairsService;
  const service = new HoldPartsService(
    prisma as unknown as PrismaService,
    repairs,
  );
  return {
    service,
    prisma,
    audit,
    ticketWrites,
    partWrites,
    createdParts,
  };
}

const body = (over: Record<string, unknown> = {}) => ({
  lines: [{ holdPartId: P1, unitCost: 250, quantity: 2 }],
  dismiss: [P2],
  lastUpdatedAt: STAMP,
  ...over,
});

describe('HoldPartsService.add (AC-18)', () => {
  it('appends ticked lines as parts, links them, dismisses the rest and totals with ticketTotal', async () => {
    const { service, prisma, audit, ticketWrites, partWrites, createdParts } =
      setup();
    await service.add('t1', body(), admin, defaultAbility(admin));

    // Offered lines only: never a rejected or cancelled hold's
    expect(prisma.ticketHoldPart.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: [P1, P2] },
          hold: expect.objectContaining({
            endCause: { in: ['RESUMED', 'OUTSOURCED', 'OVERRIDE'] },
          }) as unknown,
        }) as unknown,
      }),
    );
    expect(createdParts).toEqual([
      {
        repairTicketId: 't1',
        description: 'Brake pads',
        unitCost: 250,
        quantity: 2,
        subtotal: 500,
        // Spec 0051, AC-11: the hold part's Parts list link comes along
        partId: 'p-pads',
      },
    ]);
    // The old 500 plus the new 500, labour 300
    expect(ticketWrites[0]).toMatchObject({
      partsCost: 1000,
      laborCost: 300,
      totalCost: 1300,
      isUnlocked: false,
    });
    expect(partWrites[0]).toMatchObject({
      where: { id: P1, addedAt: null, dismissedAt: null },
      data: { repairPartId: 'rp-1' },
    });
    expect(partWrites[1]).toMatchObject({
      where: { id: { in: [P2] }, addedAt: null, dismissedAt: null },
    });
    expect(audit.map((a) => a.action)).toEqual(['COST_UPDATE']);
  });

  it('only dismisses: no cost change, no audit row', async () => {
    const { service, audit, ticketWrites, createdParts } = setup({
      offered: [{ id: P2, name: 'Rotor' }],
    });
    await service.add(
      't1',
      body({ lines: [], dismiss: [P2] }),
      admin,
      defaultAbility(admin),
    );
    expect(createdParts).toEqual([]);
    expect(ticketWrites[0]).not.toHaveProperty('partsCost');
    expect(audit).toEqual([]);
  });

  it('relocks an unlocked closed ticket with LOCKED, like the costs save', async () => {
    const { service, audit } = setup({
      status: RepairStatus.CLOSED,
      isUnlocked: true,
    });
    await service.add('t1', body(), admin, defaultAbility(admin));
    expect(audit.map((a) => a.action)).toEqual(['COST_UPDATE', 'LOCKED']);
    expect(audit[0].note).toBe('Missed a part');
  });

  it('adds parts while the work is in progress', async () => {
    const { service, audit } = setup({ status: RepairStatus.IN_PROGRESS });
    await service.add('t1', body(), admin, defaultAbility(admin));
    expect(audit.map((a) => a.action)).toEqual(['COST_UPDATE']);
  });

  it.each([
    ['Assigned', { status: RepairStatus.ASSIGNED }],
    ['On hold', { status: RepairStatus.ON_HOLD }],
    ['locked', { status: RepairStatus.CLOSED }],
    ['a lump sum', { isLumpSum: true }],
  ])('refuses while the costs are not editable (%s)', async (_, opts) => {
    const { service, prisma } = setup(opts);
    const error = await refusal(
      service.add('t1', body(), admin, defaultAbility(admin)),
    );
    expect(error.getStatus()).toBe(400);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses a line that is not offered (rejected hold, other ticket, already added)', async () => {
    const { service, prisma } = setup({ offered: [{ id: P1, name: 'Pads' }] });
    const error = await refusal(
      service.add('t1', body(), admin, defaultAbility(admin)),
    );
    expect(error.getResponse()).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses an empty request and a part named twice', async () => {
    const { service } = setup();
    for (const over of [{ lines: [], dismiss: [] }, { dismiss: [P1] }]) {
      const error = await refusal(
        service.add('t1', body(over), admin, defaultAbility(admin)),
      );
      expect(error.getStatus()).toBe(400);
    }
  });

  it('answers 409 on a stale ticket, before and inside the transaction', async () => {
    const before = setup();
    const stale = await refusal(
      before.service.add(
        't1',
        body({ lastUpdatedAt: '2026-12-09T00:00:00.000Z' }),
        admin,
        defaultAbility(admin),
      ),
    );
    expect(stale.getStatus()).toBe(409);

    const inside = setup({ takeCount: 0 });
    const lost = await refusal(
      inside.service.add('t1', body(), admin, defaultAbility(admin)),
    );
    expect(lost.getStatus()).toBe(409);
  });

  it('answers 409 HOLD_PART_TAKEN when someone added the line first', async () => {
    const { service } = setup({ partCount: 0 });
    const error = await refusal(
      service.add('t1', body(), admin, defaultAbility(admin)),
    );
    expect(error.getResponse()).toMatchObject({ code: 'HOLD_PART_TAKEN' });
  });

  it('refuses a caller without ticket.costs.edit on the ticket', async () => {
    const { service } = setup();
    const error = await refusal(
      service.add('t1', body(), mechanic, defaultAbility(mechanic)),
    );
    expect(error.getStatus()).toBe(403);
  });
});
