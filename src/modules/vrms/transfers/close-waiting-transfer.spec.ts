import type { Prisma } from '@prisma/client';
import { closeWaitingTransfer } from './close-waiting-transfer';

// covers: spec 0034 AC-8 (the automatic close, by System)

const AT = new Date('2026-12-01T03:00:00.001Z');

function fakeTx(waiting: { mechanicId: string } | null, count = 1) {
  const writes: { kind: string; data: Record<string, unknown> }[] = [];
  const tx = {
    transferRequest: {
      findFirst: jest.fn(() =>
        Promise.resolve(
          waiting
            ? { id: 'r1', requestedByName: 'Jun Reyes', ...waiting }
            : null,
        ),
      ),
      updateMany: jest.fn((args: { data: Record<string, unknown> }) => {
        writes.push({ kind: 'request', data: args.data });
        return Promise.resolve({ count });
      }),
    },
    auditLog: {
      create: jest.fn((args: { data: Record<string, unknown> }) => {
        writes.push({ kind: 'audit', data: args.data });
        return Promise.resolve({});
      }),
    },
  };
  return { tx: tx as unknown as Prisma.TransactionClient, writes };
}

describe('closeWaitingTransfer (spec 0034, AC-8)', () => {
  it('closes the waiting request on a status change, with a System row at the given time', async () => {
    const { tx, writes } = fakeTx({ mechanicId: 'm1' });
    await expect(
      closeWaitingTransfer(tx, 't1', 'STATUS_CHANGED', AT),
    ).resolves.toBe(true);
    expect(writes[0]).toEqual({
      kind: 'request',
      data: {
        status: 'CANCELLED',
        cancelCause: 'STATUS_CHANGED',
        decidedAt: AT,
      },
    });
    expect(writes[1].data).toMatchObject({
      action: 'TRANSFER_CANCELLED',
      actorUserId: null,
      actorRole: 'SYSTEM',
      createdAt: AT,
    });
  });

  it('closes on the requester leaving only when the requester is among those removed', async () => {
    const other = fakeTx({ mechanicId: 'm1' });
    await expect(
      closeWaitingTransfer(other.tx, 't1', 'REQUESTER_REMOVED', AT, ['m2']),
    ).resolves.toBe(false);
    expect(other.writes).toEqual([]);

    const requester = fakeTx({ mechanicId: 'm1' });
    await expect(
      closeWaitingTransfer(requester.tx, 't1', 'REQUESTER_REMOVED', AT, ['m1']),
    ).resolves.toBe(true);
  });

  it('does nothing with no waiting request, or one decided at the same moment', async () => {
    const none = fakeTx(null);
    await expect(
      closeWaitingTransfer(none.tx, 't1', 'STATUS_CHANGED', AT),
    ).resolves.toBe(false);
    const raced = fakeTx({ mechanicId: 'm1' }, 0);
    await expect(
      closeWaitingTransfer(raced.tx, 't1', 'STATUS_CHANGED', AT),
    ).resolves.toBe(false);
    expect(raced.writes.filter((w) => w.kind === 'audit')).toEqual([]);
  });
});
