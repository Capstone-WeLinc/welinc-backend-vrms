import { RepairStatus, type Prisma } from '@prisma/client';
import { takeQueued } from '../../notifications/notify-queue';
import { queueBmsRepairUpdate } from '../../integrations/bms/bms-repair-updates';
import { endHoldWithMove, holdEndCauseFor } from './hold-writes';

jest.mock('../../integrations/bms/bms-repair-updates', () => ({
  queueBmsRepairUpdate: jest.fn(() => Promise.resolve({ deliveryId: 'b-1' })),
}));

// covers: spec 0049 AC-4 and AC-11 (a move out of On hold other than M8 ends the hold)

type AuditRow = { action: string; actorRole: string | null; changes: unknown };

const H = 3_600_000;
const NOW = new Date('2026-12-10T02:00:00.000Z');
const admin = {
  sub: 'admin-1',
  email: 'a@welinc.com',
  name: 'Ana',
  roles: [{ role: 'ADMIN', system: 'VRMS' }],
  system: 'VRMS',
};

function fakeTx(
  hold: object | null,
  dueAt: Date | null = new Date(NOW.getTime() + 50 * H),
) {
  const tx = {
    ticketHold: {
      findFirst: jest.fn().mockResolvedValue(hold),
      update: jest
        .fn<Promise<object>, [{ data: Record<string, unknown> }]>()
        .mockResolvedValue({}),
    },
    auditLog: {
      create: jest
        .fn<Promise<object>, [{ data: AuditRow }]>()
        .mockResolvedValue({}),
    },
    repairTicket: {
      findUniqueOrThrow: jest
        .fn()
        .mockResolvedValue({ id: 't1', dueAt, dueAtSource: 'HOLD' }),
      update: jest.fn().mockResolvedValue({}),
    },
  };
  return { tx, client: tx as unknown as Prisma.TransactionClient };
}

const openHold = {
  id: 'h1',
  startedAt: new Date(NOW.getTime() - 48 * H),
  expectedAt: new Date(NOW.getTime() + 45 * H),
  dueAtBefore: new Date(NOW.getTime() - 43 * H),
  dueSourceBefore: 'MANUAL',
  workLeftMinutes: 300,
};
const held = { id: 't1', repairStatus: RepairStatus.ON_HOLD };

describe('endHoldWithMove (AC-4)', () => {
  beforeEach(() => jest.mocked(queueBmsRepairUpdate).mockClear());

  it('names the cause by the move', () => {
    expect(holdEndCauseFor({ id: 'M9' })).toBe('OUTSOURCED');
    expect(holdEndCauseFor({ id: 'M14' })).toBe('CANCELLED');
    expect(holdEndCauseFor({ id: 'OV' })).toBe('OVERRIDE');
  });

  it('does nothing outside On hold, or on M8 (the hold routes end it)', async () => {
    const { tx, client } = fakeTx(openHold);
    await endHoldWithMove(
      client,
      { id: 't1', repairStatus: RepairStatus.IN_PROGRESS },
      { id: 'M7', to: RepairStatus.ON_HOLD },
      admin,
      NOW,
      NOW,
    );
    await endHoldWithMove(
      client,
      held,
      { id: 'M8', to: RepairStatus.IN_PROGRESS },
      admin,
      NOW,
      NOW,
    );
    expect(tx.ticketHold.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    ['M9', RepairStatus.OUTSOURCED, 'OUTSOURCED'],
    ['M14', RepairStatus.CANCELLED, 'CANCELLED'],
    ['OV', RepairStatus.CLOSED, 'OVERRIDE'],
  ])(
    'ends the hold on %s to %s as %s with no date write',
    async (id, to, cause) => {
      const { tx, client } = fakeTx(openHold);
      await endHoldWithMove(client, held, { id, to }, admin, NOW, NOW);
      expect(tx.ticketHold.update).toHaveBeenCalledWith({
        where: { id: 'h1' },
        data: {
          endedAt: NOW,
          endCause: cause,
          endedByUserId: null,
          endedByName: null,
        },
      });
      const row = tx.auditLog.create.mock.calls[0][0].data;
      expect(row.action).toBe('HOLD_ENDED');
      expect(row.actorRole).toBe('SYSTEM');
      expect(row.changes).toEqual([
        { field: 'endCause', before: null, after: cause },
      ]);
      // No date write: the shop's date, or a finished ticket
      expect(tx.repairTicket.update).not.toHaveBeenCalled();
      expect(queueBmsRepairUpdate).not.toHaveBeenCalled();
    },
  );

  it('restores the date on an override to an open status, without its own BMS update or notice', async () => {
    const { tx, client } = fakeTx(openHold);
    await endHoldWithMove(
      client,
      held,
      { id: 'OV', to: RepairStatus.IN_PROGRESS },
      admin,
      NOW,
      NOW,
    );
    const restored = new Date(NOW.getTime() + 5 * H);
    expect(tx.ticketHold.update.mock.calls[0][0].data).toMatchObject({
      endCause: 'OVERRIDE',
      dueAtRestored: restored,
    });
    expect(tx.repairTicket.update).toHaveBeenCalledWith({
      where: { id: 't1' },
      data: { dueAt: restored, dueAtSource: 'MANUAL' },
    });
    expect(tx.auditLog.create.mock.calls.map((c) => c[0].data.action)).toEqual([
      'HOLD_ENDED',
      'TICKET_EDITED',
    ]);
    expect(queueBmsRepairUpdate).not.toHaveBeenCalled();
    expect(takeQueued(tx)).toEqual([]);
  });

  it('keeps no date for a ticket that had none', async () => {
    const { tx, client } = fakeTx(
      { ...openHold, dueAtBefore: null, workLeftMinutes: 0 },
      null,
    );
    await endHoldWithMove(
      client,
      held,
      { id: 'OV', to: RepairStatus.ASSIGNED },
      admin,
      NOW,
      NOW,
    );
    expect(tx.ticketHold.update).toHaveBeenCalled();
    expect(tx.repairTicket.update).not.toHaveBeenCalled();
  });
});
