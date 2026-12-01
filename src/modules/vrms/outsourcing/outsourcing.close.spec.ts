import type { HttpException } from '@nestjs/common';
import { Prisma, RepairStatus } from '@prisma/client';
import { defaultAbility } from '../../../auth/permissions/permissions.fake';
import { UserRole } from '../../../auth/built-in-roles.testing';
import type { PrismaService } from '../../../shared/prisma.service';
import { OutsideShopsService } from '../../integrations/fleet/outside-shops.service';
import { FakeFleet } from '../../integrations/fleet/vmms-fleet.fake';
import { FakeNotifications } from '../../notifications/notifications.fake';
import type { AttachmentsService } from '../../attachments/attachments.service';
import { applyStatusMove } from '../apply-status-move';
import type { RepairsService } from '../repairs.service';
import { OutsourcingService } from './outsourcing.service';

jest.mock('../apply-status-move', () => ({ applyStatusMove: jest.fn() }));

// covers: spec 0038 AC-5, AC-6; 0003 AC-32, AC-35 to AC-37, AC-40 (the close, with Prisma faked;
// the move itself is applyStatusMove's own tested helper)

const admin = {
  sub: '00000000-0000-4000-8000-000000000009',
  email: 'ria@welinc.com',
  name: 'Ria Santos',
  roles: [{ role: UserRole.ADMIN, system: 'VRMS' }],
  system: 'VRMS',
};
const UPDATED = new Date('2026-12-04T01:00:00.000Z');
const SENT = new Date(Date.now() - 2 * 86_400_000);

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
  jobState?: 'AT_SHOP' | 'AWAITING_APPROVAL' | null;
  authorized?: string | null;
  linkedReceipts?: number;
  closedSum?: string | null;
  jobUpdated?: number;
};

function setup(opts: Opts = {}) {
  const ticket = {
    id: 't1',
    repairNumber: 'REP-20261203-K7Q2',
    repairStatus: opts.status ?? RepairStatus.OUTSOURCED,
    updatedAt: UPDATED,
    vehicleId: 'v1',
    partsCost: new Prisma.Decimal('1500.00'),
    laborCost: new Prisma.Decimal('500.00'),
    outsourcedCost: null,
    totalCost: new Prisma.Decimal('2000.00'),
    isLumpSum: false,
  };
  const job = {
    id: 'j1',
    sequence: 1,
    state: opts.jobState === undefined ? 'AT_SHOP' : opts.jobState,
    sentAt: SENT,
    expectedAt: new Date('2026-12-06T01:00:00.000Z'),
    shopName: 'Pampanga Truck Care',
    authorizedAmount: opts.authorized ?? null,
    finalCost: null,
  };
  const audits: { action: string; changes: unknown }[] = [];
  const jobUpdates: Record<string, unknown>[] = [];
  const db = {
    repairTicket: {
      findFirst: jest.fn(() => Promise.resolve(ticket)),
      findUniqueOrThrow: jest.fn(() => Promise.resolve(ticket)),
    },
    outsourcedJob: {
      findFirst: jest.fn(() =>
        Promise.resolve(job.state === null ? null : job),
      ),
      aggregate: jest.fn(() =>
        Promise.resolve({ _sum: { finalCost: opts.closedSum ?? null } }),
      ),
      updateMany: jest.fn((args: { data: Record<string, unknown> }) => {
        jobUpdates.push(args.data);
        return Promise.resolve({ count: opts.jobUpdated ?? 1 });
      }),
      findUniqueOrThrow: jest.fn(() =>
        Promise.resolve({
          ...job,
          ...jobUpdates[0],
          reasonName: 'Specialist work',
          reasonNote: null,
          vmmsProviderId: 's1',
          freeMechanicsAtSend: 0,
          workRequested: 'Issue 1: Gearbox',
          sentByUserId: admin.sub,
          sentByName: admin.name,
          approvedByName: null,
          approvedAt: null,
          returnedCount: 0,
          lastReturnReason: null,
        }),
      ),
    },
    attachment: {
      count: jest.fn(() => Promise.resolve(opts.linkedReceipts ?? 1)),
    },
    auditLog: {
      create: jest.fn(
        (args: { data: { action: string; changes: unknown } }) => {
          audits.push(args.data);
          return Promise.resolve({});
        },
      ),
    },
    $queryRaw: jest.fn(() => Promise.resolve([{ id: 't1' }])),
  };
  const prisma = {
    ...db,
    $transaction: jest.fn((fn: (tx: typeof db) => unknown) => fn(db)),
  } as unknown as PrismaService;
  jest.mocked(applyStatusMove).mockReset().mockResolvedValue(undefined);
  const repairs = {
    present: jest.fn(() => Promise.resolve({ id: 't1' })),
    outsourceApprovalPolicy: () => ({
      threshold: 20000,
      overAuthorizedPercent: 10,
    }),
    repeatRule: () => ({ count: 3, windowDays: 90 }),
  } as unknown as RepairsService;
  const service = new OutsourcingService(
    prisma,
    repairs,
    new OutsideShopsService(new FakeFleet().asClient()),
    new FakeNotifications().asService(),
    {} as AttachmentsService,
  );
  return { service, audits, jobUpdates, db };
}

const body = (over: Record<string, unknown> = {}) => ({
  receiptIds: ['a0000000-0000-4000-8000-000000000001'],
  finalCost: 8000,
  returnedAt: new Date(Date.now() - 60_000).toISOString(),
  inspectionNote: ' Road tested ',
  lastUpdatedAt: UPDATED.toISOString(),
  ...over,
});

describe('OutsourcingService.close (0003 AC-35)', () => {
  it('closes straight away under the thresholds: M11, the cost joins the total, the repeat check runs', async () => {
    const s = setup();
    const res = await s.service.close(
      't1',
      body(),
      admin,
      defaultAbility(admin),
    );

    expect(res.approvalNeeded).toBe(false);
    const [, , move, , , , options] =
      jest.mocked(applyStatusMove).mock.calls[0];
    expect(move.id).toBe('M11');
    expect(options?.data).toEqual({ outsourcedCost: 8000, totalCost: 10000 });
    expect(options?.repeatRule).toEqual({ count: 3, windowDays: 90 });
    expect(options?.audit?.action).toBe('OUTSOURCE_CLOSE_SUBMITTED');
    expect(JSON.stringify(options?.audit)).not.toContain('8000');
    expect(s.jobUpdates[0]).toMatchObject({
      state: 'CLOSED',
      finalCost: 8000,
      inspectionNote: 'Road tested',
      approvalRule: null,
      closedByUserId: admin.sub,
    });
    // 0038 AC-5: the money in its own COST_UPDATE row
    expect(s.audits).toHaveLength(1);
    expect(s.audits[0].action).toBe('COST_UPDATE');
    expect(s.audits[0].changes).toEqual(
      expect.arrayContaining([
        { field: 'shopFinalCost', before: null, after: '8000.00' },
        { field: 'outsourcedCost', before: null, after: '8000.00' },
      ]),
    );
  });

  it('adds to the shop costs of earlier closed jobs', async () => {
    const s = setup({ closedSum: '3000.00' });
    await s.service.close('t1', body(), admin, defaultAbility(admin));
    const options = jest.mocked(applyStatusMove).mock.calls[0][6];
    expect(options?.data).toEqual({ outsourcedCost: 11000, totalCost: 13000 });
  });

  it('waits for approval at the threshold: M10, no cost added yet, the rule kept', async () => {
    const s = setup();
    const res = await s.service.close(
      't1',
      body({ finalCost: 25000 }),
      admin,
      defaultAbility(admin),
    );
    expect(res.approvalNeeded).toBe(true);
    const [, , move, , , , options] =
      jest.mocked(applyStatusMove).mock.calls[0];
    expect(move.id).toBe('M10');
    expect(options?.data).toEqual({});
    expect(options?.repeatRule).toBeUndefined();
    expect(s.jobUpdates[0]).toMatchObject({
      state: 'AWAITING_APPROVAL',
      approvalRule: 'THRESHOLD',
      endedAt: null,
    });
  });

  it('waits for approval when well over the authorized amount', async () => {
    const s = setup({ authorized: '10000.00' });
    await s.service.close(
      't1',
      body({ finalCost: 11500 }),
      admin,
      defaultAbility(admin),
    );
    expect(s.jobUpdates[0]).toMatchObject({ approvalRule: 'OVER_AUTHORIZED' });
  });

  it('answers 400 for a receipt not linked to the job and a return before the send (AC-40)', async () => {
    const unlinked = await refusal(
      setup({ linkedReceipts: 0 }).service.close(
        't1',
        body(),
        admin,
        defaultAbility(admin),
      ),
    );
    expect(unlinked.getStatus()).toBe(400);
    const early = await refusal(
      setup().service.close(
        't1',
        body({ returnedAt: new Date(SENT.getTime() - 1).toISOString() }),
        admin,
        defaultAbility(admin),
      ),
    );
    expect(early.getStatus()).toBe(400);
    expect(applyStatusMove).not.toHaveBeenCalled();
  });

  it('answers 422 when the ticket is not Outsourced or the job is not at the shop, 409 when stale', async () => {
    const status = await refusal(
      setup({ status: RepairStatus.PENDING_APPROVAL }).service.close(
        't1',
        body(),
        admin,
        defaultAbility(admin),
      ),
    );
    expect(codeOf(status)).toBe('WRONG_STATUS');
    const waiting = await refusal(
      setup({ jobState: 'AWAITING_APPROVAL' }).service.close(
        't1',
        body(),
        admin,
        defaultAbility(admin),
      ),
    );
    expect(codeOf(waiting)).toBe('WRONG_JOB_STATE');
    const none = await refusal(
      setup({ jobState: null }).service.close(
        't1',
        body(),
        admin,
        defaultAbility(admin),
      ),
    );
    expect(codeOf(none)).toBe('NO_OPEN_JOB');
    const stale = await refusal(
      setup().service.close(
        't1',
        body({ lastUpdatedAt: '2026-12-01T00:00:00.000Z' }),
        admin,
        defaultAbility(admin),
      ),
    );
    expect(stale.getStatus()).toBe(409);
  });
});
