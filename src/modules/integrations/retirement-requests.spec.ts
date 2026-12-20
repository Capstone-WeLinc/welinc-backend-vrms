import type { Prisma } from '@prisma/client';
import { takeQueued } from '../notifications/notify-queue';
import {
  assertNoRetirementWaiting,
  requestRetirement,
} from './retirement-requests';

// covers: spec 0029 AC-28 (child 0005): the retirement request a beyond repair close sends

const AT = new Date('2026-12-03T02:00:00.000Z');
const admin = {
  sub: '00000000-0000-4000-8000-000000000002',
  email: 'vrms.admin@welinc.com',
  name: 'Victor Ramos',
  roles: [{ role: 'ADMIN', system: 'VRMS' }],
  system: 'VRMS',
};

function fakeTx(opts: { waiting?: boolean; vmmsVehicleId?: string | null }) {
  const tx = {
    $executeRaw: jest.fn().mockResolvedValue(0),
    retirementRequest: {
      findFirst: jest
        .fn()
        .mockResolvedValue(opts.waiting ? { id: 'r1' } : null),
      create: jest.fn().mockResolvedValue({}),
    },
    repairTicket: {
      findUniqueOrThrow: jest.fn().mockResolvedValue({
        repairNumber: 'REP-20261203-AB12',
        vehicleId: 'v1',
        vehicle: {
          vmmsVehicleId:
            opts.vmmsVehicleId === undefined ? 'vm-1' : opts.vmmsVehicleId,
        },
      }),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    delivery: { create: jest.fn().mockResolvedValue({}) },
  };
  return { tx, client: tx as unknown as Prisma.TransactionClient };
}

/** The `data` of a mock's first create call. */
const firstData = (mock: jest.Mock) =>
  (mock.mock.calls[0] as [{ data: Record<string, unknown> }])[0].data;

describe('assertNoRetirementWaiting', () => {
  it('refuses with 409 RETIREMENT_PENDING while a request waits', async () => {
    const { tx, client } = fakeTx({ waiting: true });
    await expect(
      assertNoRetirementWaiting(client, { vehicleId: 'v1' }),
    ).rejects.toMatchObject({
      response: { statusCode: 409, code: 'RETIREMENT_PENDING' },
    });
    const [query] = tx.retirementRequest.findFirst.mock.calls[0] as [
      Record<string, unknown>,
    ];
    expect(query).toMatchObject({
      where: { vehicleId: 'v1', status: 'WAITING' },
    });
  });

  it('lets the ticket through when nothing waits', async () => {
    const { client } = fakeTx({});
    await expect(
      assertNoRetirementWaiting(client, { repairTicketId: 't1' }),
    ).resolves.toBeUndefined();
  });
});

describe('requestRetirement', () => {
  it('stores the request, writes RETIREMENT_REQUESTED and queues RETIREMENT_REQUEST', async () => {
    const { tx, client } = fakeTx({});
    const id = await requestRetirement(
      client,
      't1',
      { reason: 'Chassis cracked', estimatedRepairCost: 385000 },
      admin,
      AT,
    );
    expect(firstData(tx.retirementRequest.create)).toMatchObject({
      id,
      repairTicketId: 't1',
      vehicleId: 'v1',
      reason: 'Chassis cracked',
      estimatedRepairCost: 385000,
      requestedByUserId: admin.sub,
      requestedByName: 'Victor Ramos',
    });
    expect(firstData(tx.auditLog.create)).toMatchObject({
      repairTicketId: 't1',
      action: 'RETIREMENT_REQUESTED',
      note: 'Chassis cracked',
    });
    expect(firstData(tx.delivery.create)).toMatchObject({
      kind: 'RETIREMENT_REQUEST',
      target: 'VMMS',
      repairTicketId: 't1',
      retirementRequestId: id,
      payload: {
        requestId: id,
        vmmsVehicleId: 'vm-1',
        repairTicketNumber: 'REP-20261203-AB12',
        reason: 'Chassis cracked',
        estimatedRepairCost: 385000,
        occurredAt: AT.toISOString(),
      },
    });
    // The Admins hear of it through the caller's notify()
    expect(takeQueued(client)).toEqual([
      {
        type: 'retirement.requested',
        ticketId: 't1',
        data: { reason: 'Chassis cracked', estimatedRepairCost: 385000 },
      },
    ]);
  });

  it('leaves the cost out of the payload when none was given', async () => {
    const { tx, client } = fakeTx({});
    await requestRetirement(
      client,
      't1',
      { reason: 'Chassis cracked' },
      admin,
      AT,
    );
    const payload = firstData(tx.delivery.create).payload as Record<
      string,
      unknown
    >;
    expect(payload).not.toHaveProperty('estimatedRepairCost');
    expect(firstData(tx.retirementRequest.create)).toMatchObject({
      estimatedRepairCost: null,
    });
  });

  it('never asks for a truck VMMMS does not know', async () => {
    const { tx, client } = fakeTx({ vmmsVehicleId: null });
    await expect(
      requestRetirement(client, 't1', { reason: 'Chassis cracked' }, admin, AT),
    ).rejects.toThrow('A retirement request needs a VMMMS truck');
    expect(tx.delivery.create).not.toHaveBeenCalled();
  });
});
