import {
  HttpException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { RepairStatus } from '@prisma/client';
import { defaultAbility } from '../../auth/permissions/permissions.fake';
import { UserRole } from '../../auth/built-in-roles.testing';
import type { PrismaService } from '../../shared/prisma.service';
import { setDueAt } from '../integrations/bms/set-due-at';
import { ExpediteDecisionsService } from './expedite-decisions.service';
import type { RepairsService } from './repairs.service';
import { FakeNotifications } from '../notifications/notifications.fake';

// covers: spec 0029 AC-11 and AC-19 (answering a BMS expedite request, child 0003)

jest.mock('../integrations/bms/set-due-at', () => ({
  setDueAt: jest.fn(() => Promise.resolve(true)),
}));

const admin = {
  sub: '00000000-0000-4000-8000-000000000010',
  email: 'vrms.admin@welinc.com',
  name: 'Victor Ramos',
  roles: [{ role: UserRole.ADMIN, system: 'VRMS' }],
  system: 'VRMS',
};

const LOADED = new Date('2026-11-28T01:00:00.000Z');
const CLOCK = new Date('2026-11-28T02:00:00.000Z');
const DUE = '2026-12-01T09:00:00.000Z';

/** The refusal a call ends in, typed for the assertions. */
const refusal = (call: Promise<unknown>): Promise<HttpException> =>
  call.then(
    () => {
      throw new Error('expected a refusal');
    },
    (error: HttpException) => error,
  );

function setup(
  opts: {
    status?: string;
    lockedStatus?: string;
    stampCount?: number;
    ticketStatus?: RepairStatus;
    atShopJobId?: string;
  } = {},
) {
  const calls: string[] = [];
  const deliveries: { kind: string; payload: Record<string, unknown> }[] = [];
  const ticket = {
    id: 't1',
    repairNumber: 'REP-20261128-0003',
    repairStatus: opts.ticketStatus ?? RepairStatus.IN_PROGRESS,
    priority: 'MEDIUM',
    dueAt: null,
    isUnlocked: false,
    updatedAt: LOADED,
    assignments: [],
  };
  const tx = {
    $queryRaw: jest.fn((strings: TemplateStringsArray) => {
      if (strings.join('?').includes('FROM expedite_requests')) {
        calls.push('lock');
        return Promise.resolve([{ status: opts.lockedStatus ?? 'WAITING' }]);
      }
      return Promise.resolve([{ at: CLOCK }]);
    }),
    $executeRaw: jest.fn((strings: TemplateStringsArray) => {
      // The queue signal (spec 0037) is no ticket lock
      if (strings.join('?').includes('pg_notify')) return Promise.resolve(1);
      calls.push('ticket lock');
      return Promise.resolve(1);
    }),
    repairTicket: {
      updateMany: jest.fn(() => {
        calls.push('stamp');
        return Promise.resolve({ count: opts.stampCount ?? 1 });
      }),
    },
    // Spec 0038 (0002 AC-20): the shop job the truck is at, if any
    outsourcedJob: {
      findFirst: jest.fn(() =>
        Promise.resolve(opts.atShopJobId ? { id: opts.atShopJobId } : null),
      ),
      update: jest.fn(() => Promise.resolve({})),
    },
    expediteRequest: {
      update: jest.fn(() => {
        calls.push('request');
        return Promise.resolve({});
      }),
    },
    auditLog: {
      create: jest.fn((args: { data: { action: string } }) => {
        calls.push(args.data.action);
        return Promise.resolve({});
      }),
    },
    delivery: {
      create: jest.fn(
        (args: {
          data: { kind: string; payload: Record<string, unknown> };
        }) => {
          calls.push('delivery');
          deliveries.push(args.data);
          return Promise.resolve({});
        },
      ),
    },
  };
  const prisma = {
    expediteRequest: {
      findUnique: jest.fn().mockResolvedValue({
        status: opts.status ?? 'WAITING',
        repairTicketId: 't1',
        jobOrderNumber: 'JO-2026-0142',
      }),
    },
    repairTicket: { findUniqueOrThrow: jest.fn().mockResolvedValue(ticket) },
    $transaction: jest.fn((run: (t: typeof tx) => unknown) => run(tx)),
  };
  const repairs = {
    // Spec 0030: the due date recompute (its own rules are tested in due-dates.spec.ts)
    recomputeDueAt: jest.fn().mockResolvedValue(false),
    present: jest.fn(() => Promise.resolve({ id: 't1' })),
  };
  const notifications = new FakeNotifications();
  const service = new ExpediteDecisionsService(
    prisma as unknown as PrismaService,
    repairs as unknown as RepairsService,
    notifications.asService(),
  );
  return { service, tx, calls, deliveries, ticket, repairs, notifications };
}

describe('ExpediteDecisionsService.accept (AC-19)', () => {
  beforeEach(() => {
    jest.mocked(setDueAt).mockClear();
    // Only the clock is fake: DUE is a date after it, as a hand set date must be (spec 0048, AC-23)
    jest.useFakeTimers({
      now: CLOCK,
      doNotFake: [
        'nextTick',
        'setImmediate',
        'clearImmediate',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'queueMicrotask',
        'performance',
      ],
    });
  });
  afterEach(() => jest.useRealTimers());

  it('refuses a date that is not after now, and writes nothing', async () => {
    const { service, calls } = setup();
    const past = await refusal(
      service.accept(
        'x1',
        {
          priority: 'HIGH',
          dueAt: '2026-11-27T09:00:00.000Z',
          updatedAt: LOADED.toISOString(),
        },
        admin,
        defaultAbility(admin),
      ),
    );
    expect(past.getStatus()).toBe(400);
    expect((past.getResponse() as { code: string }).code).toBe(
      'DUE_DATE_OUT_OF_RANGE',
    );
    expect(calls).toEqual([]);
    expect(setDueAt).not.toHaveBeenCalled();
  });

  it('moves the shop job date too and keeps the shop as the date source when the truck is at a shop (spec 0038 AC-20)', async () => {
    const { service, tx } = setup({ atShopJobId: 'job-1' });
    await service.accept(
      'x1',
      { priority: 'HIGH', dueAt: DUE, updatedAt: LOADED.toISOString() },
      admin,
      defaultAbility(admin),
    );
    expect(tx.outsourcedJob.update).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      data: { expectedAt: new Date(DUE) },
    });
    expect(setDueAt).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ id: 't1' }),
      expect.objectContaining({ dueAt: new Date(DUE), source: 'OUTSOURCE' }),
      admin,
      expect.any(Date),
    );
  });

  it('stamps the ticket first, then locks the request, audits, sets the date and answers', async () => {
    const { service, tx, calls, deliveries } = setup();
    await service.accept(
      'x1',
      { priority: 'HIGH', dueAt: DUE, updatedAt: LOADED.toISOString() },
      admin,
      defaultAbility(admin),
    );
    // Ticket lock before the request's: the same order as intake and the close
    expect(calls.slice(0, 2)).toEqual(['stamp', 'lock']);
    expect(calls).toContain('EXPEDITE_ACCEPTED');
    expect(tx.repairTicket.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 't1', updatedAt: LOADED },
        data: expect.objectContaining({ priority: 'HIGH' }) as unknown,
      }),
    );
    const priorityRow = tx.auditLog.create.mock.calls
      .map((c) => c[0].data as Record<string, unknown>)
      .find((d) => d.action === 'TICKET_EDITED');
    expect(priorityRow).toMatchObject({
      changes: [{ field: 'priority', before: 'MEDIUM', after: 'HIGH' }],
      note: 'Expedite JO-2026-0142',
    });
    expect(setDueAt).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ id: 't1' }),
      {
        dueAt: new Date(DUE),
        source: 'MANUAL',
        reason: 'Expedite JO-2026-0142',
      },
      admin,
      expect.any(Date),
    );
    expect(tx.expediteRequest.update).toHaveBeenCalledWith({
      where: { id: 'x1' },
      data: expect.objectContaining({
        status: 'ACCEPTED',
        newPriority: 'HIGH',
        newDueAt: new Date(DUE),
        decidedByName: 'Victor Ramos',
      }) as unknown,
    });
    expect(deliveries).toEqual([
      expect.objectContaining({
        kind: 'EXPEDITE_ANSWER',
        payload: expect.objectContaining({
          decision: 'ACCEPTED',
          priority: 'HIGH',
          expectedReturnAt: DUE,
        }) as unknown,
      }),
    ]);
  });

  it('writes no priority row and no date when neither changes', async () => {
    const { service, calls } = setup();
    await service.accept(
      'x1',
      { priority: 'MEDIUM', updatedAt: LOADED.toISOString() },
      admin,
      defaultAbility(admin),
    );
    expect(calls).not.toContain('TICKET_EDITED');
    expect(setDueAt).not.toHaveBeenCalled();
  });

  it('works an automatic date out again for a new priority with no date given (spec 0030, AC-5)', async () => {
    const { service, tx, repairs } = setup();
    Object.assign(tx.repairTicket, {
      findUniqueOrThrow: jest.fn().mockResolvedValue({ dueAt: new Date(DUE) }),
    });
    await service.accept(
      'x1',
      { priority: 'HIGH', updatedAt: LOADED.toISOString() },
      admin,
      defaultAbility(admin),
    );
    expect(repairs.recomputeDueAt).toHaveBeenCalledWith(
      tx,
      't1',
      expect.objectContaining({ trigger: { expedite: 'JO-2026-0142' } }),
    );
    expect(setDueAt).not.toHaveBeenCalled();
  });

  it('writes only the given date as MANUAL, with no recompute (spec 0030)', async () => {
    const { service, repairs } = setup();
    await service.accept(
      'x1',
      { priority: 'HIGH', dueAt: DUE, updatedAt: LOADED.toISOString() },
      admin,
      defaultAbility(admin),
    );
    expect(setDueAt).toHaveBeenCalledTimes(1);
    expect(repairs.recomputeDueAt).not.toHaveBeenCalled();
  });

  // Spec 0049, AC-12: a date can't land on a held ticket; an accept with no date can
  it('answers 409 TICKET_ON_HOLD to an accept with a date on a held ticket', async () => {
    const { service } = setup({ ticketStatus: RepairStatus.ON_HOLD });
    const held = await refusal(
      service.accept(
        'x1',
        { priority: 'HIGH', dueAt: DUE, updatedAt: LOADED.toISOString() },
        admin,
        defaultAbility(admin),
      ),
    );
    expect(held.getStatus()).toBe(409);
    expect((held.getResponse() as { code: string }).code).toBe(
      'TICKET_ON_HOLD',
    );
    expect(setDueAt).not.toHaveBeenCalled();
    const { service: noDate } = setup({ ticketStatus: RepairStatus.ON_HOLD });
    await noDate.accept(
      'x1',
      { priority: 'MEDIUM', updatedAt: LOADED.toISOString() },
      admin,
      defaultAbility(admin),
    );
  });

  it('refuses a stale ticket and an answered request', async () => {
    const stale = await refusal(
      setup().service.accept(
        'x1',
        { priority: 'HIGH', updatedAt: '2026-11-28T00:00:00.000Z' },
        admin,
        defaultAbility(admin),
      ),
    );
    expect(stale).toBeInstanceOf(ConflictException);
    expect(stale.getResponse()).toMatchObject({ code: 'STALE' });

    const answered = await refusal(
      setup({ lockedStatus: 'DECLINED' }).service.accept(
        'x1',
        { priority: 'HIGH', updatedAt: LOADED.toISOString() },
        admin,
        defaultAbility(admin),
      ),
    );
    expect(answered.getResponse()).toMatchObject({
      code: 'EXPEDITE_ALREADY_DECIDED',
    });
  });
});

describe('ExpediteDecisionsService.decline (AC-19)', () => {
  it('declines with the reason, audits it and answers BMS, leaving the ticket’s updatedAt', async () => {
    const { service, tx, calls, deliveries } = setup();
    await service.decline(
      'x1',
      { reason: 'No parts until Thursday' },
      admin,
      defaultAbility(admin),
    );
    expect(calls).toEqual([
      'ticket lock',
      'lock',
      'request',
      'EXPEDITE_DECLINED',
      'delivery',
    ]);
    expect(tx.repairTicket.updateMany).not.toHaveBeenCalled();
    expect(deliveries[0].payload).toMatchObject({
      decision: 'DECLINED',
      reason: 'No parts until Thursday',
      priority: null,
      expectedReturnAt: null,
    });
  });

  it('answers 404 for an unknown request and 409 for one already answered', async () => {
    const { service } = setup();
    jest
      .mocked(
        (service as unknown as { prisma: PrismaService }).prisma.expediteRequest
          .findUnique,
      )
      .mockResolvedValueOnce(null);
    await expect(
      service.decline(
        'x9',
        { reason: 'Not now' },
        admin,
        defaultAbility(admin),
      ),
    ).rejects.toBeInstanceOf(NotFoundException);

    const answered = await refusal(
      setup({ status: 'ACCEPTED' }).service.decline(
        'x1',
        { reason: 'Not now' },
        admin,
        defaultAbility(admin),
      ),
    );
    expect(answered.getResponse()).toMatchObject({
      code: 'EXPEDITE_ALREADY_DECIDED',
    });
  });
});
