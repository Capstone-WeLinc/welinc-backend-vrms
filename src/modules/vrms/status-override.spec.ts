import { RepairStatus } from '@prisma/client';
import { overrideView } from './repairs.service';
import { overrideMechanicProblem, reopenGuard } from './status-override';

// Spec 0033: the mechanic rule and the read side's override values

describe('overrideMechanicProblem (AC-2, AC-11)', () => {
  it('refuses Open with a mechanic and Assigned with none, and allows the rest', () => {
    expect(
      overrideMechanicProblem(RepairStatus.OPEN, 1)?.getResponse(),
    ).toMatchObject({ code: 'HAS_MECHANICS' });
    expect(
      overrideMechanicProblem(RepairStatus.ASSIGNED, 0)?.getResponse(),
    ).toMatchObject({ code: 'NO_MECHANICS' });
    expect(overrideMechanicProblem(RepairStatus.OPEN, 0)).toBeNull();
    expect(overrideMechanicProblem(RepairStatus.ASSIGNED, 2)).toBeNull();
    expect(overrideMechanicProblem(RepairStatus.IN_PROGRESS, 0)).toBeNull();
    expect(overrideMechanicProblem(RepairStatus.CLOSED, 0)).toBeNull();
  });
});

describe('overrideView (AC-5, AC-9)', () => {
  const AT = new Date('2026-12-01T02:00:00.000Z');
  const row = (before: string, after: string, createdAt = AT) => ({
    changes: [{ field: 'repairStatus', before, after }],
    note: 'Closed by mistake',
    actorName: 'Ana Reyes',
    actorEmail: 'vrms.admin@welinc.com',
    createdAt,
  });

  it('shows the line while the override is the latest status move', () => {
    const view = overrideView(
      {
        repairStatus: RepairStatus.IN_PROGRESS,
        statusChangedAt: AT,
        verifiedByUserId: null,
      },
      row('CLOSED', 'IN_PROGRESS'),
    );
    expect(view.override).toEqual({
      byName: 'Ana Reyes',
      at: AT.toISOString(),
      reason: 'Closed by mistake',
      from: 'CLOSED',
    });
    expect(view.closedByOverride).toBe(false);
  });

  it('hides the line after any later move', () => {
    const later = new Date(AT.getTime() + 60_000);
    expect(
      overrideView(
        {
          repairStatus: RepairStatus.FOR_VERIFICATION,
          statusChangedAt: later,
          verifiedByUserId: null,
        },
        row('CLOSED', 'IN_PROGRESS'),
      ).override,
    ).toBeNull();
  });

  it('marks a verifierless close as by override only when the newest override closed it', () => {
    const closed = {
      repairStatus: RepairStatus.CLOSED,
      statusChangedAt: AT,
      verifiedByUserId: null,
    };
    expect(
      overrideView(closed, row('FOR_VERIFICATION', 'CLOSED')),
    ).toMatchObject({
      closedByOverride: true,
      closedByOverrideName: 'Ana Reyes',
    });
    // Closed without a verifier, never by override
    expect(overrideView(closed, null).closedByOverride).toBe(false);
    // A Chief verified it after an older override reopened it
    expect(
      overrideView(
        { ...closed, verifiedByUserId: 'chief-1' },
        row('CLOSED', 'IN_PROGRESS', new Date(0)),
      ).closedByOverride,
    ).toBe(false);
  });
});

describe('reopenGuard (AC-12)', () => {
  const ticket = {
    id: 't1',
    vehicleId: '00000000-0000-4000-8000-0000000000v1',
    repairStatus: RepairStatus.CLOSED,
  };

  function fakeTx(
    truck: { is_active: boolean; deleted: boolean } | null,
    open: { id: string; repairNumber: string } | null,
  ) {
    const calls: string[] = [];
    const tx = {
      $queryRaw: jest.fn((sql: { sql: string }) => {
        calls.push(sql.sql.includes('FOR UPDATE') ? 'lock' : 'query');
        return Promise.resolve(truck ? [truck] : []);
      }),
      repairTicket: {
        findFirst: jest.fn((args: unknown) => {
          calls.push('find');
          return Promise.resolve(open && { ...open, args });
        }),
      },
    };
    return { tx: tx as never, calls, findFirst: tx.repairTicket.findFirst };
  }

  const active = { is_active: true, deleted: false };

  it('locks the truck, then refuses another open ticket with its link', async () => {
    const other = { id: 't2', repairNumber: 'REP-20261201-0002' };
    const { tx, calls, findFirst } = fakeTx(active, other);
    const err = await reopenGuard(tx, ticket, RepairStatus.IN_PROGRESS).catch(
      (e: { getStatus(): number; getResponse(): unknown }) => e,
    );
    expect(calls).toEqual(['lock', 'find']);
    expect(err?.getStatus()).toBe(409);
    expect(err?.getResponse()).toMatchObject({
      code: 'OPEN_TICKET_EXISTS',
      ticket: { id: 't2', repairNumber: 'REP-20261201-0002' },
      message:
        'This truck already has an open repair, REP-20261201-0002. Close or cancel it first.',
    });
    // Every open status counts, and the reopened ticket itself is left out
    expect(findFirst.mock.calls[0][0]).toMatchObject({
      where: { vehicleId: ticket.vehicleId, id: { not: 't1' } },
    });
  });

  it('refuses a truck that left the fleet before looking for tickets', async () => {
    for (const truck of [
      { is_active: false, deleted: false },
      { is_active: true, deleted: true },
    ]) {
      const { tx, calls } = fakeTx(truck, {
        id: 't2',
        repairNumber: 'REP-2',
      });
      await expect(
        reopenGuard(tx, ticket, RepairStatus.OPEN),
      ).rejects.toMatchObject({ response: { code: 'TRUCK_INACTIVE' } });
      expect(calls).toEqual(['lock']);
    }
  });

  it('passes a reopen on a free, active truck', async () => {
    const { tx } = fakeTx(active, null);
    await expect(
      reopenGuard(
        tx,
        { ...ticket, repairStatus: RepairStatus.CANCELLED },
        RepairStatus.FOR_VERIFICATION,
      ),
    ).resolves.toBeUndefined();
  });

  it('takes no lock on a move that is not a reopen', async () => {
    for (const [from, to] of [
      [RepairStatus.CLOSED, RepairStatus.CANCELLED],
      [RepairStatus.CANCELLED, RepairStatus.CLOSED],
      [RepairStatus.IN_PROGRESS, RepairStatus.OPEN],
      [RepairStatus.OPEN, RepairStatus.CLOSED],
    ] as const) {
      const { tx, calls } = fakeTx(null, null);
      await reopenGuard(tx, { ...ticket, repairStatus: from }, to);
      expect(calls).toEqual([]);
    }
  });
});
