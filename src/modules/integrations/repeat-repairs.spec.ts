import type { Prisma } from '@prisma/client';
import {
  checkRepeatRepair,
  repeatCategories,
  type ClosedInWindow,
} from './repeat-repairs';

// covers: spec 0029 AC-29 (child 0005): the repeat repair rule and its alert

const NOW = new Date('2026-12-03T02:00:00.000Z');
const day = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
const rule = { count: 3, windowDays: 90 };

const closed = (
  id: string,
  daysAgo: number,
  categoryIds: string[],
): ClosedInWindow => ({
  id,
  repairNumber: `REP-${id}`,
  closedAt: day(daysAgo),
  categoryIds,
});

describe('repeatCategories', () => {
  it('flags a category of the closing ticket that reaches the count, oldest first', () => {
    const hits = repeatCategories(
      ['brakes', 'tires'],
      [
        closed('t3', 0, ['brakes']),
        closed('t1', 60, ['brakes', 'engine']),
        closed('t2', 20, ['brakes', 'tires']),
      ],
      3,
    );
    expect([...hits.keys()]).toEqual(['brakes']);
    expect(hits.get('brakes')!.map((t) => t.id)).toEqual(['t1', 't2', 't3']);
  });

  it('flags nothing below the count, and never a category the closing ticket lacks', () => {
    const rows = [
      closed('t1', 10, ['engine']),
      closed('t2', 5, ['engine']),
      closed('t3', 0, ['brakes', 'engine']),
    ];
    expect(repeatCategories(['brakes'], rows, 3).size).toBe(0);
    expect(repeatCategories(['engine'], rows, 4).size).toBe(0);
  });
});

function fakeTx(opts: {
  issues?: { categoryId: string | null }[];
  closed?: { id: string; daysAgo: number; categoryIds: string[] }[];
  alreadySent?: boolean;
  vmmsVehicleId?: string | null;
}) {
  const deliveries: { data: Record<string, unknown> }[] = [];
  const tx = {
    $executeRaw: jest.fn().mockResolvedValue(0),
    repairTicket: {
      findUniqueOrThrow: jest.fn().mockResolvedValue({
        vehicleId: 'v1',
        vehicle: {
          vmmsVehicleId:
            opts.vmmsVehicleId === undefined ? 'vmms-v1' : opts.vmmsVehicleId,
        },
        issues: opts.issues ?? [{ categoryId: 'brakes' }],
      }),
      findMany: jest.fn().mockResolvedValue(
        (opts.closed ?? []).map((c) => ({
          id: c.id,
          repairNumber: `REP-${c.id}`,
          closedAt: day(c.daysAgo),
          issues: c.categoryIds.map((categoryId) => ({ categoryId })),
        })),
      ),
      update: jest.fn().mockResolvedValue({}),
    },
    issueCategory: {
      findMany: jest.fn().mockResolvedValue([{ id: 'brakes', name: 'Brakes' }]),
    },
    repeatAlert: {
      findFirst: jest
        .fn()
        .mockResolvedValue(opts.alreadySent ? { id: 'a0' } : null),
      create: jest.fn().mockResolvedValue({}),
    },
    delivery: {
      create: jest.fn((args: { data: Record<string, unknown> }) => {
        deliveries.push(args);
        return Promise.resolve({});
      }),
    },
  };
  return { tx, client: tx as unknown as Prisma.TransactionClient, deliveries };
}

const three = [
  { id: 't1', daysAgo: 70, categoryIds: ['brakes'] },
  { id: 't2', daysAgo: 30, categoryIds: ['brakes'] },
  { id: 't3', daysAgo: 0, categoryIds: ['brakes'] },
];

describe('checkRepeatRepair', () => {
  it('marks the ticket and queues one REPEAT_REPAIR with no ticket on the row', async () => {
    const { tx, client, deliveries } = fakeTx({ closed: three });
    await expect(checkRepeatRepair(client, 't3', rule, NOW)).resolves.toBe(
      true,
    );
    expect(tx.repairTicket.update).toHaveBeenCalledWith({
      where: { id: 't3' },
      data: { isRepeatRepair: true },
    });
    // Only tickets closed within the window are counted
    const [query] = tx.repairTicket.findMany.mock.calls[0] as [
      Record<string, unknown>,
    ];
    expect(query).toMatchObject({
      where: {
        vehicleId: 'v1',
        repairStatus: 'CLOSED',
        closedAt: { gte: day(90) },
      },
    });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].data).toMatchObject({
      target: 'VMMS',
      kind: 'REPEAT_REPAIR',
      repairTicketId: undefined,
      payload: {
        vmmsVehicleId: 'vmms-v1',
        category: 'Brakes',
        repairTicketNumbers: ['REP-t1', 'REP-t2', 'REP-t3'],
        windowDays: 90,
        count: 3,
        occurredAt: NOW.toISOString(),
      },
    });
  });

  it('sends once per category per window, but still marks the ticket', async () => {
    const { tx, client, deliveries } = fakeTx({
      closed: three,
      alreadySent: true,
    });
    await expect(checkRepeatRepair(client, 't3', rule, NOW)).resolves.toBe(
      true,
    );
    expect(tx.repairTicket.update).toHaveBeenCalled();
    expect(tx.repeatAlert.create).not.toHaveBeenCalled();
    expect(deliveries).toHaveLength(0);
  });

  it('does nothing below the count or for a ticket with no category', async () => {
    const below = fakeTx({ closed: three.slice(1) });
    await expect(
      checkRepeatRepair(below.client, 't3', rule, NOW),
    ).resolves.toBe(false);
    expect(below.tx.repairTicket.update).not.toHaveBeenCalled();
    const none = fakeTx({ issues: [{ categoryId: null }], closed: three });
    await expect(checkRepeatRepair(none.client, 't3', rule, NOW)).resolves.toBe(
      false,
    );
    expect(none.tx.repairTicket.findMany).not.toHaveBeenCalled();
  });

  it('keeps the alert row but sends nothing for a truck not linked to VMMS', async () => {
    const { tx, client, deliveries } = fakeTx({
      closed: three,
      vmmsVehicleId: null,
    });
    await checkRepeatRepair(client, 't3', rule, NOW);
    expect(tx.repeatAlert.create).toHaveBeenCalled();
    expect(deliveries).toHaveLength(0);
  });
});
