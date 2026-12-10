import { recurringIssuesOf, vehicleRecurringIssues } from './repeat-repairs';

// Spec 0036, AC-14: the new ticket hint counts with the same rule that marks a ticket.

const brakes = { id: 'c1', name: 'Brakes' };
const cooling = { id: 'c2', name: 'Cooling' };

function closed(n: number, ...categories: { id: string; name: string }[]) {
  return {
    id: `t${n}`,
    repairNumber: `REP-${n}`,
    closedAt: new Date(`2026-11-0${n}T00:00:00Z`),
    issues: categories.map((category) => ({ category })),
  };
}

describe('recurringIssuesOf (spec 0036 AC-14, spec 0048 AC-8)', () => {
  it('shows a category at the repeat count, with its newest ticket and id', () => {
    const out = recurringIssuesOf(
      [closed(1, brakes), closed(3, brakes, cooling), closed(2, brakes)],
      3,
    );
    expect(out).toEqual([
      {
        categoryId: 'c1',
        categoryName: 'Brakes',
        count: 3,
        lastTicketId: 't3',
        lastRepairNumber: 'REP-3',
        lastClosedAt: new Date('2026-11-03T00:00:00Z'),
        lastMechanics: [],
      },
    ]);
  });

  it('prefers people with time entries on the last ticket over assignments (spec 0048, AC-8)', () => {
    const t3 = {
      ...closed(3, brakes),
      timeEntries: [
        { mechanic: { id: 'm1', name: 'Tech A' } },
        { mechanic: { id: 'm1', name: 'Tech A' } },
        { mechanic: { id: 'm2', name: 'Tech B' } },
      ],
      assignments: [{ mechanic: { id: 'm3', name: 'Tech C' } }],
    };
    const out = recurringIssuesOf(
      [closed(1, brakes), closed(2, brakes), t3],
      3,
    );
    expect(out[0].lastTicketId).toBe('t3');
    expect(out[0].lastMechanics).toEqual([
      { id: 'm1', name: 'Tech A' },
      { id: 'm2', name: 'Tech B' },
    ]);
  });

  it('falls back to assignments when the last ticket has no time entries', () => {
    const t3 = {
      ...closed(3, brakes),
      timeEntries: [],
      assignments: [
        { mechanic: { id: 'm3', name: 'Tech C' } },
        { mechanic: { id: 'm4', name: 'Tech D' } },
      ],
    };
    const out = recurringIssuesOf(
      [closed(1, brakes), closed(2, brakes), t3],
      3,
    );
    expect(out[0].lastMechanics).toEqual([
      { id: 'm3', name: 'Tech C' },
      { id: 'm4', name: 'Tech D' },
    ]);
  });

  it('shows nothing one ticket below the count', () => {
    expect(
      recurringIssuesOf([closed(1, brakes), closed(2, brakes)], 3),
    ).toEqual([]);
  });

  it('counts a ticket once even with two issues in one category', () => {
    expect(
      recurringIssuesOf([closed(1, brakes, brakes), closed(2, brakes)], 3),
    ).toEqual([]);
  });

  it('ignores issues with no category', () => {
    const t = { ...closed(1), issues: [{ category: null }] };
    expect(recurringIssuesOf([t, t, t], 2)).toEqual([]);
  });

  it('reads only the truck closed tickets inside the window', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const now = new Date('2026-12-01T00:00:00Z');
    await vehicleRecurringIssues(
      { repairTicket: { findMany } } as never,
      'v1',
      { count: 3, windowDays: 90 },
      now,
    );
    const [args] = findMany.mock.calls[0] as [{ where: unknown }];
    expect(args.where).toEqual({
      vehicleId: 'v1',
      repairStatus: 'CLOSED',
      closedAt: { gte: new Date('2026-09-02T00:00:00Z') },
    });
  });
});
