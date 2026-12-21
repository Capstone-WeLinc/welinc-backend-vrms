import { ForbiddenException, type HttpException } from '@nestjs/common';
import { Prisma, RepairStatus } from '@prisma/client';
import { buildAbility } from '../../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../../auth/permissions/catalog';
import { defaultAbility } from '../../../auth/permissions/permissions.fake';
import { UserRole } from '../../../auth/built-in-roles.testing';
import type { PrismaService } from '../../../shared/prisma.service';
import { setDueAt } from '../../integrations/bms/set-due-at';
import { OutsideShopsService } from '../../integrations/fleet/outside-shops.service';
import { FakeFleet } from '../../integrations/fleet/vmms-fleet.fake';
import { FakeNotifications } from '../../notifications/notifications.fake';
import { applyStatusMove } from '../apply-status-move';
import { releaseMechanics } from '../release-mechanics';
import type { RepairsService } from '../repairs.service';
import { OutsourcingService } from './outsourcing.service';
import type { AttachmentsService } from '../../attachments/attachments.service';
import { vehicleOdometerFloor } from '../odometer';

jest.mock('../odometer', () => ({
  vehicleOdometerFloor: jest.fn(() => Promise.resolve(182_400)),
}));

jest.mock('../apply-status-move', () => ({ applyStatusMove: jest.fn() }));
jest.mock('../../integrations/bms/set-due-at', () => ({ setDueAt: jest.fn() }));
jest.mock('../release-mechanics', () => ({ releaseMechanics: jest.fn() }));

// covers: spec 0038 AC-2, AC-4, AC-5; 0002 AC-15 to AC-19 and AC-31 (the send, with Prisma faked;
// the move, the due date and the release are their own tested helpers)

const person = (sub: string, name: string, role: string) => ({
  sub,
  email: `${name.split(' ')[0].toLowerCase()}@welinc.com`,
  name,
  roles: [{ role, system: 'VRMS' }],
  system: 'VRMS',
});
const admin = person(
  '00000000-0000-4000-8000-000000000009',
  'Ria Santos',
  UserRole.ADMIN,
);

const SHOP = {
  id: '6f1c2a8e-4b1d-4c55-9a51-0c3e7b9d1a77',
  name: 'Pampanga Truck Care',
};
const REASON = {
  id: 'b0000000-0000-4000-8000-000000000001',
  name: 'Specialist work',
};
const UPDATED = new Date('2026-12-03T01:00:00.000Z');
const STORED_JOB = {
  id: 'j1',
  sequence: 2,
  sentAt: new Date('2026-12-03T01:30:00.000Z'),
  expectedAt: new Date('2026-12-06T09:00:00.000Z'),
  shopName: SHOP.name,
  workRequested: 'Issue 1: Worn pads',
  authorizedAmount: '20000.00',
  sentByName: 'Ria Santos',
  repairTicket: {
    id: 't1',
    repairNumber: 'REP-20261203-K7Q2',
    vehicleId: 'v1',
    garage: { name: 'Valenzuela Garage' },
    vehicle: {
      plateNumber: 'NAB 4321',
      model: 'Isuzu Giga',
      vehicleType: { name: 'Tractor head' },
    },
  },
};

const refusal = (call: Promise<unknown>): Promise<HttpException> =>
  call.then(
    () => {
      throw new Error('expected a refusal');
    },
    (error: HttpException) => error,
  );
const codeOf = (e: HttpException) =>
  (e.getResponse() as { code?: string }).code;

type Opts = {
  status?: RepairStatus;
  readable?: boolean;
  openJobs?: number;
  shops?: (typeof SHOP)[] | null | 'unavailable';
  reason?: typeof REASON | null;
  createFails?: boolean;
  maxSequence?: number | null;
  storageDown?: boolean;
  storedJobOrder?: boolean;
};

function setup(opts: Opts = {}) {
  const calls: string[] = [];
  const ticket = {
    id: 't1',
    repairNumber: 'REP-20261203-K7Q2',
    garage: { name: 'Marikina' },
    repairStatus: opts.status ?? RepairStatus.IN_PROGRESS,
    updatedAt: UPDATED,
    vehicleId: 'v1',
    dueAt: new Date('2026-12-04T00:00:00.000Z'),
    dueAtSource: 'PRIORITY',
  };
  const created: Record<string, unknown>[] = [];
  const db = {
    repairTicket: {
      findFirst: jest.fn(() =>
        Promise.resolve(opts.readable === false ? null : ticket),
      ),
      findUniqueOrThrow: jest.fn(() => Promise.resolve(ticket)),
    },
    lookupValue: {
      findFirst: jest.fn(() =>
        Promise.resolve(opts.reason === undefined ? REASON : opts.reason),
      ),
      findMany: jest.fn(() => Promise.resolve([REASON])),
    },
    mechanic: { count: jest.fn(() => Promise.resolve(3)) },
    repairIssue: {
      findMany: jest.fn(() => Promise.resolve([{ description: 'Worn pads' }])),
    },
    outsourcedJob: {
      aggregate: jest.fn(() =>
        Promise.resolve({ _max: { sequence: opts.maxSequence ?? null } }),
      ),
      count: jest.fn(() => Promise.resolve(opts.openJobs ?? 0)),
      findMany: jest.fn(() => Promise.resolve([])),
      findFirst: jest.fn(() =>
        Promise.resolve({ id: 'j1', vmmsProviderId: SHOP.id }),
      ),
      findUniqueOrThrow: jest.fn(() => Promise.resolve(STORED_JOB)),
      create: jest.fn((args: { data: Record<string, unknown> }) => {
        calls.push('job created');
        if (opts.createFails) {
          return Promise.reject(
            new Prisma.PrismaClientKnownRequestError('Unique constraint', {
              code: 'P2002',
              clientVersion: 'test',
            }),
          );
        }
        created.push(args.data);
        return Promise.resolve({
          ...args.data,
          state: 'AT_SHOP',
          returnedAt: null,
          finalCost: null,
          inspectionNote: null,
          closedByUserId: null,
          closedByName: null,
          closeSubmittedAt: null,
          approvalRule: null,
          approvedByName: null,
          approvedAt: null,
          returnedCount: 0,
          lastReturnReason: null,
          endedAt: null,
          endReason: null,
        });
      }),
    },
    attachment: {
      findFirst: jest.fn(() =>
        Promise.resolve(
          opts.storedJobOrder
            ? {
                id: 'a0',
                kind: 'JOB_ORDER',
                fileName: 'x.pdf',
                createdAt: new Date(),
              }
            : null,
        ),
      ),
    },
    $queryRaw: jest.fn(() => {
      calls.push('ticket lock');
      return Promise.resolve([{ id: 't1' }]);
    }),
  };
  const prisma = {
    ...db,
    $transaction: jest.fn((fn: (tx: typeof db) => unknown) => fn(db)),
  } as unknown as PrismaService;

  jest
    .mocked(releaseMechanics)
    .mockReset()
    .mockImplementation(() => {
      calls.push('release');
      return Promise.resolve({
        rows: 1,
        event: {
          type: 'ticket.unassigned',
          ticketId: 't1',
          mechanicIds: ['m1', 'm2'],
        },
      });
    });
  jest
    .mocked(applyStatusMove)
    .mockReset()
    .mockImplementation(() => {
      calls.push('move');
      return Promise.resolve();
    });
  jest
    .mocked(setDueAt)
    .mockReset()
    .mockImplementation(() => {
      calls.push('due date');
      return Promise.resolve(true);
    });

  const fleet = new FakeFleet();
  fleet.shops = opts.shops === undefined ? [SHOP] : opts.shops;
  const notifications = new FakeNotifications();
  const repairs = {
    present: jest.fn(() => Promise.resolve({ id: 't1' })),
  } as unknown as RepairsService;
  const stored: Record<string, unknown>[] = [];
  const attachments = {
    storeGeneratedFile: jest.fn((input: Record<string, unknown>) => {
      calls.push('job order stored');
      if (opts.storageDown) {
        return Promise.reject(new Error('storage down'));
      }
      stored.push(input);
      return Promise.resolve({
        id: 'a1',
        kind: 'JOB_ORDER',
        fileName: input.fileName,
        createdAt: new Date(),
      });
    }),
  } as unknown as AttachmentsService;
  const service = new OutsourcingService(
    prisma,
    repairs,
    new OutsideShopsService(fleet.asClient()),
    notifications.asService(),
    attachments,
  );
  return { service, calls, created, notifications, db, stored };
}

const now = Date.now();
const body = (over: Record<string, unknown> = {}) => ({
  vmmsProviderId: SHOP.id,
  reasonId: REASON.id,
  reasonNote: ' Needs the brake lathe ',
  workRequested: 'Issue 1: Worn pads',
  sentAt: new Date(now - 60_000).toISOString(),
  expectedAt: new Date(now + 3 * 86_400_000).toISOString(),
  authorizedAmount: 20000,
  lastUpdatedAt: UPDATED.toISOString(),
  ...over,
});

describe('OutsourcingService.send (0002 AC-16 to AC-19)', () => {
  it('locks, releases the mechanics, moves with M9 and OUTSOURCE_SENT, creates the job, then sets the due date', async () => {
    const s = setup({ maxSequence: 1 });
    const result = await s.service.send(
      't1',
      body(),
      admin,
      defaultAbility(admin),
    );

    expect(s.calls).toEqual([
      'ticket lock',
      'release',
      'move',
      'job created',
      'due date',
      'job order stored',
    ]);
    const [, ticket, move, , , , options] =
      jest.mocked(applyStatusMove).mock.calls[0];
    expect(ticket.updatedAt).toEqual(UPDATED);
    expect(move.id).toBe('M9');
    expect(options?.data).toEqual({
      vmmsProviderId: SHOP.id,
      outsideShopName: SHOP.name,
    });
    // AC-5: its own type, the status change, the shop, reason, dates, number and job id, no amount
    expect(options?.audit?.action).toBe('OUTSOURCE_SENT');
    const fields = options!.audit!.changes.map((c) => c.field);
    expect(fields).toEqual([
      'repairStatus',
      'shop',
      'outsourceReason',
      'sentAt',
      'expectedAt',
      'jobOrder',
      'outsourcedJobId',
    ]);
    expect(options!.audit!.changes).toContainEqual({
      field: 'jobOrder',
      before: null,
      after: 'REP-20261203-K7Q2-S2',
    });
    expect(options!.audit!.note).toBe('Needs the brake lathe');
    // The release row is stamped first, the move's 1 ms after it
    expect(
      options!.auditAt!.getTime() -
        jest.mocked(releaseMechanics).mock.calls[0][3].getTime(),
    ).toBe(1);

    expect(s.created[0]).toMatchObject({
      sequence: 2,
      vmmsProviderId: SHOP.id,
      shopName: SHOP.name,
      reasonName: REASON.name,
      freeMechanicsAtSend: 3,
      authorizedAmount: 20000,
      sentByUserId: admin.sub,
      sentByName: 'Ria Santos',
    });
    // AC-19: the shop's return date is the due date
    const [, , change] = jest.mocked(setDueAt).mock.calls[0];
    expect(change).toEqual({
      dueAt: new Date(body().expectedAt),
      source: 'OUTSOURCE',
      reason: `Sent to ${SHOP.name}`,
    });
    // AC-18: the released mechanics hear of it
    expect(s.notifications.calls[0].events).toEqual([
      { type: 'ticket.unassigned', ticketId: 't1', mechanicIds: ['m1', 'm2'] },
    ]);
    expect(result.job).toMatchObject({
      jobOrderNumber: 'REP-20261203-K7Q2-S2',
      state: 'AT_SHOP',
      authorizedAmount: 20000,
      moneyVisible: true,
    });
  });

  it('answers 503 when VMMMS answers 404 or only a kept list is there (live list only)', async () => {
    const notFound = await refusal(
      setup({ shops: null }).service.send(
        't1',
        body(),
        admin,
        defaultAbility(admin),
      ),
    );
    expect(notFound.getStatus()).toBe(503);
    expect(codeOf(notFound)).toBe('VMMS_UNAVAILABLE');
    const down = await refusal(
      setup({ shops: 'unavailable' }).service.send(
        't1',
        body(),
        admin,
        defaultAbility(admin),
      ),
    );
    expect(down.getStatus()).toBe(503);
  });

  it('answers 409 SHOP_NOT_LISTED for a shop VMMMS no longer lists (AC-31)', async () => {
    const e = await refusal(
      setup().service.send(
        't1',
        body({ vmmsProviderId: '6f1c2a8e-4b1d-4c55-9a51-0c3e7b9d1a99' }),
        admin,
        defaultAbility(admin),
      ),
    );
    expect(codeOf(e)).toBe('SHOP_NOT_LISTED');
    expect(e.message).toBe(
      'This shop is no longer listed in VMMMS. Pick another.',
    );
  });

  it('answers 409 JOB_OPEN when a job is open, checked under the lock or by the index (0038 AC-4)', async () => {
    const s = setup({ openJobs: 1 });
    const e = await refusal(
      s.service.send('t1', body(), admin, defaultAbility(admin)),
    );
    expect(codeOf(e)).toBe('JOB_OPEN');
    expect(s.calls).toEqual(['ticket lock']);
    const raced = await refusal(
      setup({ createFails: true }).service.send(
        't1',
        body(),
        admin,
        defaultAbility(admin),
      ),
    );
    expect(codeOf(raced)).toBe('JOB_OPEN');
  });

  it('answers 403 for an authorized amount without ticket.outsource.costs, and sends without one (0038 AC-3)', async () => {
    const keys = new Set<PermissionKey>([
      'ticket.view_all',
      'ticket.outsource',
    ]);
    const sender = buildAbility(admin.sub, keys);
    const e = await refusal(setup().service.send('t1', body(), admin, sender));
    expect(e.getStatus()).toBe(403);
    const s = setup();
    const result = await s.service.send(
      't1',
      body({ authorizedAmount: undefined }),
      admin,
      sender,
    );
    expect(result.job).toMatchObject({
      authorizedAmount: null,
      moneyVisible: false,
    });
  });

  it('answers 422 from a status M9 does not start from, 404 for a ticket the caller cannot read, 409 when stale', async () => {
    const closed = await refusal(
      setup({ status: RepairStatus.FOR_VERIFICATION }).service.send(
        't1',
        body(),
        admin,
        defaultAbility(admin),
      ),
    );
    expect(closed.getStatus()).toBe(422);
    const hidden = await refusal(
      setup({ readable: false }).service.send(
        't1',
        body(),
        admin,
        defaultAbility(admin),
      ),
    );
    expect(hidden.getStatus()).toBe(404);
    const stale = await refusal(
      setup().service.send(
        't1',
        body({ lastUpdatedAt: '2026-12-02T00:00:00.000Z' }),
        admin,
        defaultAbility(admin),
      ),
    );
    expect(stale.getStatus()).toBe(409);
  });

  it('answers 400 for an inactive reason or bad dates', async () => {
    const reason = await refusal(
      setup({ reason: null }).service.send(
        't1',
        body(),
        admin,
        defaultAbility(admin),
      ),
    );
    expect(reason.message).toBe('Pick a reason from the list.');
    const dates = await refusal(
      setup().service.send(
        't1',
        body({ expectedAt: body().sentAt }),
        admin,
        defaultAbility(admin),
      ),
    );
    expect(dates.getStatus()).toBe(400);
  });
});

describe('OutsourcingService.context (0002 AC-15)', () => {
  it('answers the shops, the reasons, free mechanics, the work draft and the next number', async () => {
    const s = setup({ maxSequence: 2 });
    await expect(
      s.service.context('t1', defaultAbility(admin)),
    ).resolves.toEqual({
      shops: [
        {
          ...SHOP,
          contactPerson: null,
          phone: null,
          address: null,
          near: false,
        },
      ],
      garageName: 'Marikina',
      stale: false,
      reasons: [REASON],
      freeMechanics: 3,
      workRequestedDraft: 'Issue 1: Worn pads',
      nextJobOrderNumber: 'REP-20261203-K7Q2-S3',
    });
  });

  it('answers 503 when VMMMS answers 404 and no list is kept (no stand in shops)', async () => {
    const s = setup({ shops: null });
    const error = await refusal(s.service.context('t1', defaultAbility(admin)));
    expect(error.getStatus()).toBe(503);
    expect(codeOf(error)).toBe('VMMS_UNAVAILABLE');
  });
});

describe('the job order (0002 AC-24 to AC-27)', () => {
  it('stores the PDF after the send commits, as JOB_ORDER_CREATED, named by the job order number', async () => {
    const s = setup();
    const result = await s.service.send(
      't1',
      body(),
      admin,
      defaultAbility(admin),
    );
    expect(s.calls.slice(-1)).toEqual(['job order stored']);
    expect(s.stored[0]).toMatchObject({
      ticketId: 't1',
      kind: 'JOB_ORDER',
      outsourcedJobId: 'j1',
      fileName: 'REP-20261203-K7Q2-S2.pdf',
      mimeType: 'application/pdf',
      audit: { action: 'JOB_ORDER_CREATED' },
    });
    const pdf = s.stored[0].body as Buffer;
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(vehicleOdometerFloor).toHaveBeenCalled();
    expect(result.job.jobOrderId).toBe('a1');
  });

  it('keeps the send when storage fails, with no job order yet (AC-26)', async () => {
    const s = setup({ storageDown: true });
    const result = await s.service.send(
      't1',
      body(),
      admin,
      defaultAbility(admin),
    );
    expect(result.job).toMatchObject({ state: 'AT_SHOP', jobOrderId: null });
  });

  it('answers the stored file on Retry and never builds it again (AC-26, AC-27)', async () => {
    const s = setup({ storedJobOrder: true });
    const answer = await s.service.jobOrder('t1', admin, defaultAbility(admin));
    expect(answer.attachment.id).toBe('a0');
    expect(s.stored).toEqual([]);
    const fresh = setup();
    await expect(
      fresh.service.jobOrder('t1', admin, defaultAbility(admin)),
    ).resolves.toMatchObject({ attachment: { id: 'a1' } });
  });

  it('refuses a ticket the caller only reads, outside the garages they handle', async () => {
    const chief = person(
      '00000000-0000-4000-8000-000000000008',
      'Jun Cruz',
      UserRole.CHIEF_MECHANIC,
    );
    const s = setup();
    // Assigned to them, so readable, but at another garage
    s.db.repairTicket.findFirst.mockResolvedValueOnce({
      id: 't1',
      garageId: 'g2',
      assignments: [{ mechanic: { authUserId: chief.sub } }],
    } as never);
    await expect(
      s.service.jobOrder('t1', chief, defaultAbility(chief, ['g1'])),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(s.stored).toEqual([]);
  });
});
