import { compareRows, RowFacts } from './knowledge-rows';

// Spec 0051 AC-2: lowest_rate stays accepted and sorts as used.

const row = (name: string, uses: number): RowFacts =>
  ({
    entry: { name, updatedAt: new Date(0) },
    uses,
    lastUsedAt: null,
    stats: { seenCount: 0 },
  }) as unknown as RowFacts;

describe('compareRows', () => {
  it('sorts the old lowest_rate link as used', () => {
    const rows = [row('B', 1), row('A', 5), row('C', 5)];
    const used = [...rows].sort(compareRows('used')).map((r) => r.entry.name);
    const old = [...rows]
      .sort(compareRows('lowest_rate'))
      .map((r) => r.entry.name);
    expect(used).toEqual(['A', 'C', 'B']);
    expect(old).toEqual(used);
  });
});
