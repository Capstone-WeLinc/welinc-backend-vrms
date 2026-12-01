import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../shared/prisma.service';
import { FakeSettings } from '../../../settings/settings.fake';
import { FakeNotifications } from '../../notifications/notifications.fake';
import { payloadHash } from '../referrals/referral-intake';
import { RetirementDecisionsService } from './retirement-decisions.service';
import type { RetirementDecisionDto } from './retirement-decision.dto';
import { queueVmmsRepairEvent } from '../vmms-repair-events';
import { queueBmsRepairUpdate } from '../bms/bms-repair-updates';
import { recomputeDueAt } from '../../vrms/due-dates';

// covers: spec 0029 AC-28 (child 0005): route 16, VMMS's retirement decision

jest.mock('../vmms-repair-events', () => ({
  queueVmmsRepairEvent: jest.fn(),
}));
jest.mock('../bms/bms-repair-updates', () => ({
  CHANGE_REASON: { opened: 'Repair opened' },
  queueBmsRepairUpdate: jest.fn(),
}));
jest.mock('../../vrms/due-dates', () => ({
  recomputeDueAt: jest.fn().mockResolvedValue(true),
}));

const NOW = new Date('2026-12-03T02:00:00.000Z');
const REQUEST = '00000000-0000-4000-8000-0000000000a1';
const OLD = '00000000-0000-4000-8000-0000000000b1';

const declined: RetirementDecisionDto = {
  eventId: '00000000-0000-4000-8000-0000000000e1',
  requestId: REQUEST,
  decision: 'DECLINED',
  reason: 'Engine swap is cheaper',
  occurredAt: '2026-12-03T01:59:00.000Z',
};
const approved: RetirementDecisionDto = {
  eventId: '00000000-0000-4000-8000-0000000000e2',
  requestId: REQUEST,
  decision: 'APPROVED',
  occurredAt: '2026-12-03T01:59:00.000Z',
};

function setup(opts: {
  status?: string;
  missing?: boolean;
  openTicket?: boolean;
  stored?: { status: string; hash: string } | null;
}) {
  const tx = {
    $queryRaw: jest
      .fn()
      // 1st: the request row; 2nd: the truck lock
      .mockResolvedValueOnce(
        opts.missing
          ? []
          : [
              {
                id: REQUEST,
                status: opts.status ?? 'WAITING',
                repairTicketId: OLD,
              },
            ],
      )
      .mockResolvedValue([{ id: 'v1' }]),
    retirementRequest: { update: jest.fn().mockResolvedValue({}) },
    repairTicket: {
      findUniqueOrThrow: jest.fn().mockResolvedValue({
        id: OLD,
        repairNumber: 'REP-20261201-OLD1',
        vehicleId: 'v1',
        garageId: 'g1',
        odometer: 120_000,
        closingOdometer: 120_040,
        priority: 'HIGH',
        accountType: 'COMPANY',
        corporation: null,
        issues: [{ description: 'Engine knock', categoryId: 'c1' }],
      }),
      findFirst: jest
        .fn()
        .mockResolvedValue(
          opts.openTicket ? { id: 'x', repairNumber: 'REP-X' } : null,
        ),
      create: jest
        .fn()
        .mockResolvedValue({ id: 'new1', repairNumber: 'REP-20261203-NEW1' }),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    retirementRequest: {
      findUnique: jest.fn().mockResolvedValue(
        opts.stored
          ? {
              id: REQUEST,
              status: opts.stored.status,
              receivedPayloadHash: opts.stored.hash,
              repairTicket: {
                followUpTickets: [{ repairNumber: 'REP-20261203-NEW1' }],
              },
            }
          : null,
      ),
    },
    $transaction: jest.fn((run: (client: typeof tx) => unknown) => run(tx)),
  };
  const notifications = new FakeNotifications();
  const service = new RetirementDecisionsService(
    prisma as unknown as PrismaService,
    new FakeSettings({}),
    notifications.asService(),
  );
  return { service, tx, prisma, notifications };
}

const vmmsEvents = queueVmmsRepairEvent as jest.MockedFunction<
  typeof queueVmmsRepairEvent
>;

beforeEach(() => {
  jest.clearAllMocks();
  vmmsEvents.mockImplementation((_tx, id) =>
    Promise.resolve({ deliveryId: `d-${id}` }),
  );
});

/** The `data` of a mock's first call. */
const firstData = (mock: jest.Mock) =>
  (mock.mock.calls[0] as [{ data: Record<string, unknown> }])[0].data;

describe('RetirementDecisionsService.receive', () => {
  it('approved: records the decision, writes RETIREMENT_APPROVED, sends nothing to VMMS', async () => {
    const { service, tx } = setup({});
    await expect(service.receive(approved, approved, NOW)).resolves.toEqual({
      requestId: REQUEST,
      status: 'APPROVED',
      newRepairTicketNumber: null,
      duplicate: false,
    });
    expect(firstData(tx.retirementRequest.update)).toMatchObject({
      status: 'APPROVED',
      decisionEventId: approved.eventId,
      decidedAt: NOW,
      receivedPayloadHash: payloadHash(approved),
    });
    expect(firstData(tx.auditLog.create)).toMatchObject({
      repairTicketId: OLD,
      action: 'RETIREMENT_APPROVED',
      actorRole: 'SYSTEM',
    });
    expect(tx.repairTicket.create).not.toHaveBeenCalled();
    expect(vmmsEvents).not.toHaveBeenCalled();
  });

  it('declined: opens a linked Open ticket, queues its OPENED, then the old COMPLETED waiting on it', async () => {
    const { service, tx, notifications } = setup({});
    const answer = await service.receive(declined, declined, NOW);
    expect(answer).toMatchObject({
      status: 'DECLINED',
      newRepairTicketNumber: 'REP-20261203-NEW1',
    });
    expect(firstData(tx.repairTicket.create)).toMatchObject({
      vehicleId: 'v1',
      driverId: null,
      garageId: 'g1',
      odometer: 120_040,
      repairStatus: 'OPEN',
      priority: 'HIGH',
      previousTicketId: OLD,
      issues: {
        create: [{ description: 'Engine knock', categoryId: 'c1' }],
      },
    });
    expect(vmmsEvents.mock.calls.map((c) => [c[1], c[2], c[3]])).toEqual([
      ['new1', 'OPENED', undefined],
      [OLD, 'COMPLETED', { waitsForId: 'd-new1' }],
    ]);
    expect(queueBmsRepairUpdate).toHaveBeenCalledWith(
      tx,
      'new1',
      'Repair opened',
    );
    expect(recomputeDueAt).toHaveBeenCalled();
    expect(firstData(tx.auditLog.create)).toMatchObject({
      repairTicketId: OLD,
      action: 'RETIREMENT_DECLINED',
      note: 'Engine swap is cheaper',
    });
    expect(notifications.calls).toEqual([
      {
        actor: { userId: null, name: 'VMMS' },
        events: [
          {
            type: 'retirement.decided',
            ticketId: OLD,
            data: {
              decision: 'DECLINED',
              reason: 'Engine swap is cheaper',
              newRepairNumber: 'REP-20261203-NEW1',
            },
          },
        ],
      },
    ]);
  });

  it('declined on a truck that already has an open ticket: only the old COMPLETED', async () => {
    const { service, tx } = setup({ openTicket: true });
    const answer = await service.receive(declined, declined, NOW);
    expect(answer.newRepairTicketNumber).toBeNull();
    expect(tx.repairTicket.create).not.toHaveBeenCalled();
    expect(vmmsEvents.mock.calls.map((c) => [c[1], c[2]])).toEqual([
      [OLD, 'COMPLETED'],
    ]);
  });

  it('answers a resend with the stored answer, and refuses a changed body', async () => {
    const same = setup({
      stored: { status: 'DECLINED', hash: payloadHash(declined) },
    });
    await expect(
      same.service.receive(declined, declined, NOW),
    ).resolves.toEqual({
      requestId: REQUEST,
      status: 'DECLINED',
      newRepairTicketNumber: 'REP-20261203-NEW1',
      duplicate: true,
    });
    expect(same.prisma.$transaction).not.toHaveBeenCalled();

    const changed = setup({ stored: { status: 'DECLINED', hash: 'x' } });
    await expect(
      changed.service.receive(declined, declined, NOW),
    ).rejects.toMatchObject({ response: { code: 'EVENT_ID_REUSED' } });
  });

  it('refuses an unknown request (404) and a second decision (409)', async () => {
    await expect(
      setup({ missing: true }).service.receive(declined, declined, NOW),
    ).rejects.toMatchObject({
      response: { statusCode: 404, code: 'RETIREMENT_REQUEST_NOT_FOUND' },
    });
    await expect(
      setup({ status: 'APPROVED' }).service.receive(declined, declined, NOW),
    ).rejects.toMatchObject({
      response: { statusCode: 409, code: 'RETIREMENT_ALREADY_DECIDED' },
    });
  });

  it('runs the decision again once when the new repair number collides', async () => {
    const { service, tx, prisma } = setup({});
    tx.repairTicket.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('dup', {
        code: 'P2002',
        clientVersion: 'x',
        meta: { target: ['repair_number'] },
      }),
    );
    // After the first attempt's request row and truck lock, the retry reads the request again
    tx.$queryRaw
      .mockReset()
      .mockResolvedValueOnce([
        { id: REQUEST, status: 'WAITING', repairTicketId: OLD },
      ])
      .mockResolvedValueOnce([{ id: 'v1' }])
      .mockResolvedValueOnce([
        { id: REQUEST, status: 'WAITING', repairTicketId: OLD },
      ])
      .mockResolvedValue([{ id: 'v1' }]);
    await expect(
      service.receive(declined, declined, NOW),
    ).resolves.toMatchObject({ newRepairTicketNumber: 'REP-20261203-NEW1' });
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
  });
});
