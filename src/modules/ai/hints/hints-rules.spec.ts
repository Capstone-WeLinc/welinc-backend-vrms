import {
  alreadyListed,
  cosine,
  daysBetween,
  issueNumber,
  percent,
} from './hints-rules';

// covers: spec 0042 AC-15 (percent), AC-16 (already listed, issue numbers, days ago)

describe('hints rules', () => {
  it('scores equal vectors 1 and unrelated ones 0', () => {
    expect(cosine([1, 0], [2, 0])).toBeCloseTo(1);
    expect(cosine([1, 0], [0, 1])).toBe(0);
    expect(cosine([], [])).toBe(0);
  });

  it('rounds a score to a whole percent', () => {
    expect(percent(0.8634)).toBe(86);
    expect(percent(0.855)).toBe(86);
  });

  it('lists the form issues the typed one matches, skipping gaps', () => {
    const drafts = [[1, 0.01], [0, 1], null, [1, 0]];
    expect(alreadyListed([1, 0], drafts, 0.9)).toEqual([1, 4]);
    expect(alreadyListed([1, 0], [[0, 1]], 0.9)).toEqual([]);
  });

  it('numbers an issue by creation order', () => {
    const d = (n: number) => new Date(2026, 0, n);
    const issues = [
      { id: 'b', createdAt: d(2) },
      { id: 'a', createdAt: d(1) },
    ];
    expect(issueNumber(issues, 'a')).toBe(1);
    expect(issueNumber(issues, 'b')).toBe(2);
  });

  it('counts whole days, never negative', () => {
    expect(
      daysBetween(new Date('2026-12-01T10:00Z'), new Date('2026-12-13T09:00Z')),
    ).toBe(11);
    expect(daysBetween(new Date('2026-12-13'), new Date('2026-12-01'))).toBe(0);
  });
});
