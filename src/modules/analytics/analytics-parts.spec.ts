import { keepOnHandDays, perMonth } from './analytics-parts';

// covers: spec 0051 AC-27 (the Keep on hand window and "About N a month")

const now = new Date('2026-12-16T06:00:00.000Z');
const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000);

describe('keepOnHandDays (spec 0051, AC-27)', () => {
  it.each([
    [400, 90],
    [90, 90],
    [45, 45],
    [10, 30],
  ])('first closed repair %i days ago gives a window of %i', (ago, want) => {
    expect(keepOnHandDays(daysAgo(ago), now)).toBe(want);
  });

  it('is 30 with no closed repair', () => {
    expect(keepOnHandDays(null, now)).toBe(30);
  });
});

describe('perMonth (AC-27)', () => {
  it('rounds up', () => {
    expect(perMonth(6, 90)).toBe(2);
    expect(perMonth(7, 90)).toBe(3);
    expect(perMonth(2, 45)).toBe(2);
  });
});
