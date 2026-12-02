import type { Prisma } from '@prisma/client';
import { releaseMechanics } from './release-mechanics';
import { closeWaitingTransfer } from './transfers/close-waiting-transfer';

jest.mock('./transfers/close-waiting-transfer', () => ({
  closeWaitingTransfer: jest.fn(),
}));

// covers: spec 0038, 0002 AC-18 (the mechanic release at a send)

const actor = {
  sub: '00000000-0000-4000-8000-000000000009',
  email: 'admin@welinc.com',
  name: 'Ria Admin',
  roles: [{ role: 'ADMIN', system: 'VRMS' }],
  system: 'VRMS',
};
const at = new Date('2026-12-03T02:00:00.000Z');

function tx(mechanics: { id: string; name: string }[]) {
  const calls: string[] = [];
  const rows: { action: string; changes: unknown; createdAt: Date }[] = [];
  const client = {
    ticketAssignment: {
      findMany: jest.fn(() =>
        Promise.resolve(mechanics.map((mechanic) => ({ mechanic }))),
      ),
      deleteMany: jest.fn(() => {
        calls.push('delete');
        return Promise.resolve({ count: mechanics.length });
      }),
    },
    auditLog: {
      create: jest.fn(
        (args: {
          data: { action: string; changes: unknown; createdAt: Date };
        }) => {
          calls.push(args.data.action);
          rows.push(args.data);
          return Promise.resolve({});
        },
      ),
    },
  };
  return { client: client as unknown as Prisma.TransactionClient, calls, rows };
}

describe('releaseMechanics (0002 AC-18)', () => {
  beforeEach(() => jest.mocked(closeWaitingTransfer).mockReset());

  it('takes every mechanic off with one MECHANIC_UNASSIGNED row and their ticket.unassigned', async () => {
    jest.mocked(closeWaitingTransfer).mockResolvedValue(false);
    const t = tx([
      { id: 'm1', name: 'Jun Reyes' },
      { id: 'm2', name: 'Ana Cruz' },
    ]);
    const result = await releaseMechanics(t.client, 't1', actor, at);
    expect(t.calls).toEqual(['delete', 'MECHANIC_UNASSIGNED']);
    expect(t.rows[0].changes).toEqual([
      { field: 'mechanic', before: 'Jun Reyes', after: null },
      { field: 'mechanic', before: 'Ana Cruz', after: null },
    ]);
    expect(t.rows[0].createdAt).toEqual(at);
    expect(result).toEqual({
      rows: 1,
      event: {
        type: 'ticket.unassigned',
        ticketId: 't1',
        mechanicIds: ['m1', 'm2'],
      },
    });
  });

  it('closes a waiting transfer request as the edit path does, 1 ms later', async () => {
    jest.mocked(closeWaitingTransfer).mockResolvedValue(true);
    const t = tx([{ id: 'm1', name: 'Jun Reyes' }]);
    const result = await releaseMechanics(t.client, 't1', actor, at);
    expect(closeWaitingTransfer).toHaveBeenCalledWith(
      t.client,
      't1',
      'REQUESTER_REMOVED',
      new Date(at.getTime() + 1),
      ['m1'],
    );
    expect(result.rows).toBe(2);
  });

  it('writes nothing when nobody is on the ticket', async () => {
    const t = tx([]);
    await expect(releaseMechanics(t.client, 't1', actor, at)).resolves.toEqual({
      rows: 0,
      event: null,
    });
    expect(t.calls).toEqual([]);
    expect(closeWaitingTransfer).not.toHaveBeenCalled();
  });
});
