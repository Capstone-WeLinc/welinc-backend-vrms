import type { HttpException } from '@nestjs/common';
import { RepairStatus } from '@prisma/client';
import { UserRole } from '../../../auth/built-in-roles.testing';
import { defaultAbility } from '../../../auth/permissions/permissions.fake';
import { FakeSettings } from '../../../settings/settings.fake';
import type { PrismaService } from '../../../shared/prisma.service';
import { setDueAt } from '../../integrations/bms/set-due-at';
import { FakeNotifications } from '../../notifications/notifications.fake';
import { applyStatusMove } from '../apply-status-move';
import type { RepairsService } from '../repairs.service';
import { HoldsService } from './holds.service';

// covers: spec 0049 AC-5 to AC-13a (the hold routes' guards and orchestration, with Prisma, the
// move and the due date writer faked; holds.db.spec.ts runs them whole against PostgreSQL)

jest.mock('../apply-status-move', () => ({
  applyStatusMove: jest.fn(() =>
    Promise.resolve({ effectiveAt: null, switched: null }),
  ),
}));
jest.mock('../../integrations/bms/set-due-at', () => ({
  setDueAt: jest.fn(() => Promise.resolve(true)),
}));
const moved = jest.mocked(applyStatusMove);
const dated = jest.mocked(setDueAt);

const H = 3_600_000;
const person = (sub: string, name: string, role: string) => ({
  sub,
  email: `${name.split(' ')[0].toLowerCase()}@welinc.com`,
  name,
  roles: [{ role, system: 'VRMS' }],
  system: 'VRMS',
});
const jun = person(
  '00000000-0000-4000-8000-000000000001',
  'Jun Reyes',
  UserRole.MECHANIC,
);
const ana = person(
  '00000000-0000-4000-8000-000000000004',
  'Ana Cruz',
  UserRole.MECHANIC,
);
const chief = person(
  '00000000-0000-4000-8000-000000000002',
  'Carlo Santos',
  UserRole.CHIEF_MECHANIC,
);
const chief2 = person(
  '00000000-0000-4000-8000-000000000005',
  'Dina Lim',
  UserRole.CHIEF_MECHANIC,
);

const refusal = (call: Promise<unknown>): Promise<HttpException> =>
  call.then(
    () => {
      throw new Error('expected a refusal');
    },
    (error: HttpException) => error,
  );
const fieldsOf = (e: HttpException) =>
  (e.getResponse() as { fields?: Record<string, string> }).fields ?? {};
const codeOf = (e: HttpException) =>
  (e.getResponse() as { code?: string }).code;

const UPDATED = new Date('2026-12-10T00:00:00.000Z');
const STAMP = UPDATED.toISOString();

type Opts = {
  status?: RepairStatus;
  dueAt?: Date | null;
  dueAtSource?: string | null;
  onTicket?: string[];
  hold?: Record<string, unknown> | null;
  reason?: { id: string; name: string; code: string | null } | null;
  partValues?: {
    id: string;
    name: string;
    nameKey: string;
    isActive: boolean;
  }[];
  takeCount?: number;
  holdCount?: number;
};

function setup(opts: Opts = {}) {
  const now = Date.now();
  const onTicket = opts.onTicket ?? ['m1'];
  const ticket = {
    id: 't1',
    repairNumber: 'REP-20261201-0001',
    repairStatus: opts.status ?? RepairStatus.IN_PROGRESS,
    statusChangedAt: new Date(now - 3 * H),
    updatedAt: UPDATED,
    vehicleId: 'v1',
    garageId: 'g1',
    garage: { id: 'g1', name: 'Marikina' },
    dueAt:
      opts.dueAt === undefined ? new Date(now + 5 * H + 30_000) : opts.dueAt,
    dueAtSource: opts.dueAtSource === undefined ? 'PRIORITY' : opts.dueAtSource,
    assignments: onTicket.map((id) => ({
      mechanicId: id,
      mechanic: {
        id,
        name: id,
        authUserId: id === 'm1' ? jun.sub : `${id}-user`,
        isActive: true,
      },
    })),
  };
  const audit: { action: string; changes: unknown; note: unknown }[] = [];
  const holdWrites: { where: unknown; data: Record<string, unknown> }[] = [];
  const created: Record<string, unknown>[] = [];
  const tx = {
    repairTicket: {
      updateMany: jest.fn(() =>
        Promise.resolve({ count: opts.takeCount ?? 1 }),
      ),
      findUniqueOrThrow: jest.fn(() =>
        Promise.resolve({
          ...ticket,
          updatedAt: new Date(now),
        }),
      ),
      findUnique: jest.fn(() => Promise.resolve(null)),
    },
    ticketHold: {
      create: jest.fn((args: { data: Record<string, unknown> }) => {
        created.push(args.data);
        return Promise.resolve({ id: 'h-new' });
      }),
      updateMany: jest.fn(
        (args: { where: unknown; data: Record<string, unknown> }) => {
          holdWrites.push(args);
          return Promise.resolve({ count: opts.holdCount ?? 1 });
        },
      ),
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
    ticketHold: {
      findFirst: jest.fn((args: { where: { id?: string; endedAt?: null } }) => {
        const hold = opts.hold ?? null;
        if (!hold) return Promise.resolve(null);
        if (args.where.endedAt === null && hold.endedAt)
          return Promise.resolve(null);
        return Promise.resolve(hold);
      }),
    },
    lookupValue: {
      findFirst: jest.fn(() =>
        Promise.resolve(
          opts.reason === undefined
            ? { id: 'r-parts', name: 'Waiting for parts', code: 'parts' }
            : opts.reason,
        ),
      ),
      // Spec 0051: the Parts list values part lines may link to
      findMany: jest.fn(() => Promise.resolve(opts.partValues ?? [])),
    },
    $transaction: jest.fn((run: (t: typeof tx) => unknown) => run(tx)),
  };
  const notifications = new FakeNotifications();
  const repairs = {
    present: jest.fn(() => Promise.resolve({ id: 't1' })),
  } as unknown as RepairsService;
  const service = new HoldsService(
    prisma as unknown as PrismaService,
    repairs,
    notifications.asService(),
    new FakeSettings(),
  );
  moved.mockClear();
  dated.mockClear();
  return {
    service,
    tx,
    prisma,
    audit,
    holdWrites,
    created,
    notifications,
    ticket,
    now,
  };
}

const holdRow = (over: Record<string, unknown> = {}) => {
  const now = Date.now();
  return {
    id: 'h1',
    repairTicketId: 't1',
    reasonName: 'Waiting for parts',
    decision: 'PENDING',
    requestedByUserId: jun.sub,
    requestedByName: 'Jun Reyes',
    startedAt: new Date(now - 48 * H),
    expectedAt: new Date(now + 24 * H),
    endedAt: null,
    endCause: null,
    dueAtBefore: new Date(now - 43 * H),
    dueSourceBefore: 'MANUAL',
    dueAtRestored: null,
    workLeftMinutes: 300,
    ...over,
  };
};

const startBody = (over: Record<string, unknown> = {}) => ({
  reasonId: 'r-parts',
  expectedAt: new Date(Date.now() + 48 * H).toISOString(),
  parts: [{ name: 'Brake pads', quantity: 2, supplier: 'Auto Parts Co' }],
  lastUpdatedAt: STAMP,
  ...over,
});

describe('HoldsService.start (AC-5, AC-6, AC-7, AC-11)', () => {
  it('places an assigned mechanic’s parts hold: PENDING, due paused, move M7 with the BMS text, hold.requested', async () => {
    const { service, created, audit, notifications, ticket, now } = setup();
    await service.start('t1', startBody(), jun, defaultAbility(jun));

    expect(created[0]).toMatchObject({
      decision: 'PENDING',
      reasonName: 'Waiting for parts',
      requestedByUserId: jun.sub,
      dueAtBefore: ticket.dueAt,
      dueSourceBefore: 'PRIORITY',
      workLeftMinutes: 300,
      parts: {
        create: [
          { name: 'Brake pads', quantity: 2, supplier: 'Auto Parts Co' },
        ],
      },
    });
    expect(created[0]).not.toHaveProperty('decidedByUserId');
    expect(audit.map((a) => a.action)).toEqual(['HOLD_STARTED']);

    // The due clock pauses through setDueAt, with no BMS update and no ticket.due_changed
    const expected = new Date(startBody().expectedAt);
    expect(dated).toHaveBeenCalledTimes(1);
    const [, , change, , , options] = dated.mock.calls[0];
    expect(change.source).toBe('HOLD');
    expect(
      Math.abs(change.dueAt!.getTime() - (expected.getTime() + 300 * 60_000)),
    ).toBeLessThan(1000);
    expect(options).toEqual({ skipBmsUpdate: true, skipDueNotice: true });

    // M7 carries the BMS text and the clock rules (every running clock ends with the move)
    expect(moved).toHaveBeenCalledTimes(1);
    const [, , move, , , , moveOptions] = moved.mock.calls[0];
    expect(move.id).toBe('M7');
    expect(moveOptions).toMatchObject({
      bmsReason: 'On hold, waiting for parts',
    });
    expect(moveOptions!.clock).toMatchObject({
      statusChangedAt: ticket.statusChangedAt,
    });
    // setDueAt before the move, so the one BMS update the move queues reads the new date
    expect(dated.mock.invocationCallOrder[0]).toBeLessThan(
      moved.mock.invocationCallOrder[0],
    );

    expect(notifications.calls[0].events).toEqual([
      expect.objectContaining({ type: 'hold.requested', ticketId: 't1' }),
    ]);
    expect(now).toBeGreaterThan(0);
  });

  it('links hold parts to the Parts list: a typed name by itself, a picked value fills an empty name (spec 0051, AC-11)', async () => {
    const { service, created } = setup({
      partValues: [
        {
          id: 'p-disc',
          name: 'Clutch disc',
          nameKey: 'clutch disc',
          isActive: true,
        },
        {
          id: 'p-pads',
          name: 'Brake pads',
          nameKey: 'brake pads',
          isActive: true,
        },
      ],
    });
    await service.start(
      't1',
      startBody({
        parts: [
          { name: ' brake PADS ', quantity: 2 },
          { name: '', quantity: 1, partId: 'p-disc' },
          { name: 'Pads, brake', quantity: 1 },
        ],
      }),
      jun,
      defaultAbility(jun),
    );
    expect(created[0].parts).toEqual({
      create: [
        { name: 'brake PADS', quantity: 2, supplier: null, partId: 'p-pads' },
        { name: 'Clutch disc', quantity: 1, supplier: null, partId: 'p-disc' },
        { name: 'Pads, brake', quantity: 1, supplier: null, partId: null },
      ],
    });
  });

  it('a queued phone hold starts at its clockAt, and the date is judged against it', async () => {
    const { service, created } = setup();
    const queued = new Date(Date.now() - 40 * 60_000);
    await service.start(
      't1',
      startBody({ clockAt: queued.toISOString() }),
      jun,
      defaultAbility(jun),
    );
    expect(created[0].startedAt).toEqual(queued);
    expect(moved.mock.calls[0][6]!.clock!.at).toEqual(queued);
  });

  it('clamps a clockAt before the status change to the status change', async () => {
    const { service, created, ticket } = setup();
    await service.start(
      't1',
      startBody({ clockAt: new Date(Date.now() - 10 * H).toISOString() }),
      jun,
      defaultAbility(jun),
    );
    expect(created[0].startedAt).toEqual(ticket.statusChangedAt);
  });

  it('a Chief places it CONFIRMED at once and nobody is asked', async () => {
    const { service, created, notifications, audit } = setup();
    await service.start('t1', startBody(), chief, defaultAbility(chief));
    expect(created[0]).toMatchObject({
      decision: 'CONFIRMED',
      decidedByUserId: chief.sub,
    });
    expect(notifications.calls.flatMap((c) => c.events)).toEqual([]);
    expect(audit[0].changes).toContainEqual({
      field: 'holdDecision',
      before: null,
      after: 'CONFIRMED',
    });
  });

  it('a ticket with no due date keeps none', async () => {
    const { service, created } = setup({ dueAt: null, dueAtSource: null });
    await service.start('t1', startBody(), jun, defaultAbility(jun));
    expect(created[0]).toMatchObject({ dueAtBefore: null, workLeftMinutes: 0 });
    expect(dated).not.toHaveBeenCalled();
  });

  it('a ticket already 3 h late keeps no extra time', async () => {
    const { service, created } = setup({ dueAt: new Date(Date.now() - 3 * H) });
    await service.start('t1', startBody(), jun, defaultAbility(jun));
    expect(created[0].workLeftMinutes).toBe(0);
  });

  it('answers 409 HOLD_OPEN while a hold is open', async () => {
    const { service } = setup({ hold: holdRow() });
    const e = await refusal(
      service.start('t1', startBody(), jun, defaultAbility(jun)),
    );
    expect(codeOf(e)).toBe('HOLD_OPEN');
  });

  it('answers 400 INVALID_TRANSITION from Assigned', async () => {
    const { service } = setup({ status: RepairStatus.ASSIGNED });
    const e = await refusal(
      service.start('t1', startBody(), jun, defaultAbility(jun)),
    );
    expect(e.getStatus()).toBe(400);
    expect(codeOf(e)).toBe('INVALID_TRANSITION');
  });

  it('answers 400 for a parts hold with no parts and for Other with no note', async () => {
    const parts = await refusal(
      setup().service.start(
        't1',
        startBody({ parts: [] }),
        jun,
        defaultAbility(jun),
      ),
    );
    expect(codeOf(parts)).toBe('VALIDATION_FAILED');
    expect(fieldsOf(parts)).toHaveProperty('parts');
    const other = await refusal(
      setup({
        reason: { id: 'r-other', name: 'Other', code: 'other' },
      }).service.start(
        't1',
        startBody({ reasonId: 'r-other', parts: [] }),
        jun,
        defaultAbility(jun),
      ),
    );
    expect(fieldsOf(other)).toHaveProperty('note');
  });

  it('reads the code, so a renamed parts reason keeps the rules and the new name', async () => {
    const { service, created } = setup({
      reason: { id: 'r-parts', name: 'Parts on order', code: 'parts' },
    });
    await expect(
      service.start('t1', startBody({ parts: [] }), jun, defaultAbility(jun)),
    ).rejects.toMatchObject({ status: 400 });
    await service.start('t1', startBody(), jun, defaultAbility(jun));
    expect(created[0].reasonName).toBe('Parts on order');
    expect(moved.mock.calls[0][6]!.bmsReason).toBe('On hold, parts on order');
  });

  it('answers 409 on a stale lastUpdatedAt, before and inside the transaction', async () => {
    const early = await refusal(
      setup().service.start(
        't1',
        startBody({ lastUpdatedAt: new Date(0).toISOString() }),
        jun,
        defaultAbility(jun),
      ),
    );
    expect(early.getStatus()).toBe(409);
    const { service, created } = setup({ takeCount: 0 });
    const late = await refusal(
      service.start('t1', startBody(), jun, defaultAbility(jun)),
    );
    expect(late.getStatus()).toBe(409);
    expect(created).toEqual([]);
  });

  it('answers 403 for a mechanic not on the ticket', async () => {
    const e = await refusal(
      setup().service.start('t1', startBody(), ana, defaultAbility(ana)),
    );
    expect(e.getStatus()).toBe(403);
  });
});

describe('HoldsService.confirm and reject (AC-9, AC-13a)', () => {
  const body = { lastUpdatedAt: STAMP };

  it('confirms a pending hold and tells the requester still on the ticket', async () => {
    const { service, holdWrites, audit, notifications } = setup({
      status: RepairStatus.ON_HOLD,
      hold: holdRow(),
    });
    await service.confirm('t1', 'h1', body, chief, defaultAbility(chief));
    expect(holdWrites[0]).toMatchObject({
      where: { id: 'h1', decision: 'PENDING' },
      data: { decision: 'CONFIRMED', decidedByUserId: chief.sub },
    });
    expect(audit.map((a) => a.action)).toEqual(['HOLD_CONFIRMED']);
    expect(notifications.calls[0].events).toEqual([
      { type: 'hold.confirmed', ticketId: 't1', mechanicIds: ['m1'] },
    ]);
    expect(moved).not.toHaveBeenCalled();
  });

  it('tells nobody of a confirm when the requester left the ticket', async () => {
    const { service, notifications } = setup({
      status: RepairStatus.ON_HOLD,
      hold: holdRow(),
      onTicket: ['m2'],
    });
    await service.confirm('t1', 'h1', body, chief, defaultAbility(chief));
    expect(notifications.calls).toEqual([]);
  });

  it('refuses the requester deciding their own hold (403 OWN_HOLD)', async () => {
    const { service } = setup({
      status: RepairStatus.ON_HOLD,
      hold: holdRow({ requestedByUserId: chief.sub }),
    });
    const e = await refusal(
      service.confirm('t1', 'h1', body, chief, defaultAbility(chief)),
    );
    expect(e.getStatus()).toBe(403);
    expect(codeOf(e)).toBe('OWN_HOLD');
  });

  it('refuses a mechanic (no ticket.hold.approve)', async () => {
    const { service } = setup({
      status: RepairStatus.ON_HOLD,
      hold: holdRow(),
    });
    const e = await refusal(
      service.confirm('t1', 'h1', body, ana, defaultAbility(ana)),
    );
    expect(e.getStatus()).toBe(403);
  });

  it('answers 409 HOLD_DECIDED on a decided hold, and when the other approver wins the race', async () => {
    const decided = await refusal(
      setup({
        status: RepairStatus.ON_HOLD,
        hold: holdRow({ decision: 'CONFIRMED' }),
      }).service.confirm('t1', 'h1', body, chief, defaultAbility(chief)),
    );
    expect(codeOf(decided)).toBe('HOLD_DECIDED');
    const race = await refusal(
      setup({
        status: RepairStatus.ON_HOLD,
        hold: holdRow(),
        holdCount: 0,
      }).service.reject(
        't1',
        'h1',
        { ...body, reason: 'Parts are in stock' },
        chief2,
        defaultAbility(chief2),
      ),
    );
    expect(codeOf(race)).toBe('HOLD_DECIDED');
  });

  it('rejects an open hold: ends it, restores the date and source, M8 with no clock, requester told', async () => {
    const hold = holdRow();
    const { service, holdWrites, audit, notifications } = setup({
      status: RepairStatus.ON_HOLD,
      hold,
    });
    await service.reject(
      't1',
      'h1',
      { ...body, reason: 'Parts are in stock' },
      chief,
      defaultAbility(chief),
    );
    expect(holdWrites[0].data).toMatchObject({
      decision: 'REJECTED',
      decisionReason: 'Parts are in stock',
      endCause: 'REJECTED',
    });
    expect(audit.map((a) => a.action)).toEqual(['HOLD_REJECTED']);
    const [, , change, , , options] = dated.mock.calls[0];
    expect(change).toEqual({
      dueAt: hold.dueAtBefore,
      source: 'MANUAL',
      reason: 'Hold rejected',
    });
    expect(options).toEqual({ skipBmsUpdate: true, skipDueNotice: true });
    const [, , move, , , , moveOptions] = moved.mock.calls[0];
    expect(move.id).toBe('M8');
    expect(moveOptions).toMatchObject({ bmsReason: 'Hold rejected' });
    expect(moveOptions).not.toHaveProperty('clock');
    expect(notifications.calls[0].events).toEqual([
      {
        type: 'hold.rejected',
        ticketId: 't1',
        mechanicIds: ['m1'],
        data: { reason: 'Parts are in stock' },
      },
    ]);
  });

  it('a rejection with the requester gone tells the assigned mechanics', async () => {
    const { service, notifications } = setup({
      status: RepairStatus.ON_HOLD,
      hold: holdRow(),
      onTicket: ['m2', 'm3'],
    });
    await service.reject(
      't1',
      'h1',
      { ...body, reason: 'Not needed' },
      chief,
      defaultAbility(chief),
    );
    expect(notifications.calls[0].events[0].mechanicIds).toEqual(['m2', 'm3']);
  });

  it('rejects a hold resumed before anyone decided: no move, the date back by the hold length', async () => {
    const now = Date.now();
    const hold = holdRow({
      startedAt: new Date(now - 50 * H),
      endedAt: new Date(now - 2 * H),
      endCause: 'RESUMED',
      dueAtRestored: new Date(now + 3 * H),
    });
    const { service, tx } = setup({ status: RepairStatus.IN_PROGRESS, hold });
    tx.repairTicket.findUniqueOrThrow.mockResolvedValue({
      id: 't1',
      dueAt: hold.dueAtRestored,
      dueAtSource: 'MANUAL',
    } as never);
    await service.reject(
      't1',
      'h1',
      { ...body, reason: 'Parts were here' },
      chief,
      defaultAbility(chief),
    );
    expect(moved).not.toHaveBeenCalled();
    const [, , change, , , options] = dated.mock.calls[0];
    expect(change.dueAt).toEqual(new Date(now + 3 * H - 48 * H));
    expect(change.reason).toBe('Hold rejected');
    // Its one BMS update comes from setDueAt
    expect(options).toEqual({ skipDueNotice: true });
  });

  it('leaves a date changed by hand after the resume alone', async () => {
    const now = Date.now();
    const hold = holdRow({
      endedAt: new Date(now - 2 * H),
      endCause: 'RESUMED',
      dueAtRestored: new Date(now + 3 * H),
    });
    const { service, tx, holdWrites } = setup({
      status: RepairStatus.IN_PROGRESS,
      hold,
    });
    tx.repairTicket.findUniqueOrThrow.mockResolvedValue({
      id: 't1',
      dueAt: new Date(now + 30 * H),
      dueAtSource: 'MANUAL',
    } as never);
    await service.reject(
      't1',
      'h1',
      { ...body, reason: 'Parts were here' },
      chief,
      defaultAbility(chief),
    );
    expect(dated).not.toHaveBeenCalled();
    expect(holdWrites[0].data).toMatchObject({ decision: 'REJECTED' });
    expect(holdWrites[0].data).not.toHaveProperty('endCause');
  });

  it('wants a reject reason of 5 to 500 characters', async () => {
    const { service } = setup({
      status: RepairStatus.ON_HOLD,
      hold: holdRow(),
    });
    const e = await refusal(
      service.reject(
        't1',
        'h1',
        { ...body, reason: 'no' },
        chief,
        defaultAbility(chief),
      ),
    );
    expect(codeOf(e)).toBe('VALIDATION_FAILED');
  });
});

describe('HoldsService.resume (AC-10, AC-11)', () => {
  it('ends the hold RESUMED, restores end + work left with the old source, M8 with the caller’s clock', async () => {
    const hold = holdRow();
    const { service, holdWrites, audit } = setup({
      status: RepairStatus.ON_HOLD,
      hold,
    });
    const before = Date.now();
    await service.resume(
      't1',
      {
        lastUpdatedAt: STAMP,
        clockEntryId: '00000000-0000-4000-8000-0000000000c1',
      },
      jun,
      defaultAbility(jun),
    );
    expect(holdWrites[0].where).toEqual({ id: 'h1', endedAt: null });
    expect(holdWrites[0].data).toMatchObject({
      endCause: 'RESUMED',
      endedByUserId: jun.sub,
    });
    expect(audit.map((a) => a.action)).toEqual(['HOLD_ENDED']);
    const [, , change, , , options] = dated.mock.calls[0];
    expect(change.source).toBe('MANUAL');
    const restored = change.dueAt!.getTime();
    expect(restored).toBeGreaterThanOrEqual(before + 300 * 60_000);
    expect(restored).toBeLessThan(Date.now() + 300 * 60_000 + 1);
    expect(holdWrites[0].data.dueAtRestored).toEqual(change.dueAt);
    expect(options).toEqual({ skipBmsUpdate: true, skipDueNotice: true });
    const [, , move, , , , moveOptions] = moved.mock.calls[0];
    expect(move.id).toBe('M8');
    expect(moveOptions).toMatchObject({
      bmsReason: 'Work resumed',
      clock: {
        entryId: '00000000-0000-4000-8000-0000000000c1',
        source: 'PHONE',
      },
    });
  });

  it('resumes a PENDING hold too, leaving it undecided', async () => {
    const { service, holdWrites } = setup({
      status: RepairStatus.ON_HOLD,
      hold: holdRow(),
    });
    await service.resume(
      't1',
      { lastUpdatedAt: STAMP },
      chief,
      defaultAbility(chief),
    );
    expect(holdWrites[0].data).not.toHaveProperty('decision');
  });

  it('answers 409 NO_MECHANIC for an approver when nobody is assigned', async () => {
    const { service } = setup({
      status: RepairStatus.ON_HOLD,
      hold: holdRow(),
      onTicket: [],
    });
    const e = await refusal(
      service.resume(
        't1',
        { lastUpdatedAt: STAMP },
        chief,
        defaultAbility(chief),
      ),
    );
    expect(codeOf(e)).toBe('NO_MECHANIC');
  });

  it('answers 409 when a date change won the race (the hold row moved first)', async () => {
    const { service } = setup({
      status: RepairStatus.ON_HOLD,
      hold: holdRow(),
      holdCount: 0,
    });
    const e = await refusal(
      service.resume('t1', { lastUpdatedAt: STAMP }, jun, defaultAbility(jun)),
    );
    expect(e.getStatus()).toBe(409);
    expect(moved).not.toHaveBeenCalled();
  });

  it('answers 409 NO_OPEN_HOLD on a ticket not on hold', async () => {
    const { service } = setup();
    const e = await refusal(
      service.resume('t1', { lastUpdatedAt: STAMP }, jun, defaultAbility(jun)),
    );
    expect(codeOf(e)).toBe('NO_OPEN_HOLD');
  });
});

describe('HoldsService.changeDate (AC-13)', () => {
  it('moves the expected date, the due date with its one BMS update, writes HOLD_DATE_CHANGED and clears the late stamp', async () => {
    const hold = holdRow();
    const { service, holdWrites, audit } = setup({
      status: RepairStatus.ON_HOLD,
      hold,
    });
    const expectedAt = new Date(Date.now() + 72 * H);
    await service.changeDate(
      't1',
      {
        expectedAt: expectedAt.toISOString(),
        reason: 'Supplier is late',
        lastUpdatedAt: STAMP,
      },
      jun,
      defaultAbility(jun),
    );
    expect(holdWrites[0]).toEqual({
      where: { id: 'h1', endedAt: null },
      data: { expectedAt, partsLateNotifiedAt: null },
    });
    expect(audit[0]).toMatchObject({
      action: 'HOLD_DATE_CHANGED',
      note: 'Supplier is late',
    });
    const [, , change, , , options] = dated.mock.calls[0];
    expect(change).toMatchObject({
      dueAt: new Date(expectedAt.getTime() + 300 * 60_000),
      source: 'HOLD',
    });
    expect(options).toEqual({ skipDueNotice: true });
  });

  it('wants a reason and a date within 60 days of the hold start', async () => {
    const { service } = setup({
      status: RepairStatus.ON_HOLD,
      hold: holdRow(),
    });
    const noReason = await refusal(
      service.changeDate(
        't1',
        {
          expectedAt: new Date(Date.now() + 24 * H).toISOString(),
          reason: ' ',
          lastUpdatedAt: STAMP,
        },
        jun,
        defaultAbility(jun),
      ),
    );
    expect(codeOf(noReason)).toBe('VALIDATION_FAILED');
    const tooFar = await refusal(
      service.changeDate(
        't1',
        {
          expectedAt: new Date(Date.now() + 59 * 24 * H).toISOString(),
          reason: 'Long wait',
          lastUpdatedAt: STAMP,
        },
        jun,
        defaultAbility(jun),
      ),
    );
    expect(fieldsOf(tooFar).expectedAt).toMatch(/60 days/);
  });
});
