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

describe('recurringIssuesOf (spec 0036, AC-14)', () => {
  it('shows a category at the repeat count, with its newest ticket', () => {
    const out = recurringIssuesOf(
      [closed(1, brakes), closed(3, brakes, cooling), closed(2, brakes)],
      3,
    );
    expect(out).toEqual([
      {
        categoryId: 'c1',
        categoryName: 'Brakes',
        count: 3,
        lastRepairNumber: 'REP-3',
        lastClosedAt: new Date('2026-11-03T00:00:00Z'),
      },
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
