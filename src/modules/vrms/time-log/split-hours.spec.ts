import {
  quarterHours,
  splitSeconds,
  SplitIssue,
  suggestedHours,
  writeLoggedHours,
} from './split-hours';

// covers: spec 0039 AC-22 and AC-23. The phone keeps the same cases.

const at = (time: string) => new Date(`2026-12-08T${time}:00+08:00`);
const NOW = at('12:00');
const entry = (from: string, to: string | null) => ({
  startedAt: at(from),
  endedAt: to ? at(to) : null,
  removedAt: null,
});
const issue = (id: string, ...ticks: (string | null)[]): SplitIssue => ({
  id,
  steps: ticks.map((t) => ({ checkedAt: t ? at(t) : null })),
});
const hours = (...args: Parameters<typeof suggestedHours>) =>
  suggestedHours(...args).map((s) => s.hours);

describe('the send fill', () => {
  const ticked = [issue('1', '09:30'), issue('2', '10:15')];

  it('gives each moment to the first tick after it, the rest to the last tick', () => {
    expect(hours([entry('09:00', '10:30')], ticked, NOW)).toEqual([0.5, 1]);
  });

  it('adds up everyone', () => {
    const both = [entry('09:00', '10:30'), entry('09:00', '10:30')];
    expect(hours(both, ticked, NOW)).toEqual([1, 2]);
  });

  it('splits evenly when an issue has no ticked step', () => {
    expect(
      hours(
        [entry('09:00', '11:00')],
        [issue('1', '09:30'), issue('2', null)],
        NOW,
      ),
    ).toEqual([1, 1]);
  });

  it('gives one issue everything, a running clock counted to now', () => {
    expect(hours([entry('09:00', null)], [issue('1')], NOW)).toEqual([3]);
  });

  it('leaves out removed entries, and fills nothing with nothing logged', () => {
    expect(
      hours(
        [{ ...entry('09:00', '10:00'), removedAt: NOW }],
        [issue('1')],
        NOW,
      ),
    ).toEqual([]);
    expect(splitSeconds([], [issue('1')], NOW).get('1')).toBe(0);
  });

  it('rounds to the nearest quarter, at least one for any time, at most 200', () => {
    expect(quarterHours(0)).toBe(0);
    expect(quarterHours(60)).toBe(0.25);
    expect(quarterHours(3600 + 8 * 60)).toBe(1.25);
    expect(quarterHours(3600 + 7 * 60)).toBe(1);
    expect(quarterHours(900 * 3600)).toBe(200);
  });
});

describe('loggedHours at send (AC-24)', () => {
  const run = async (entries: object[]) => {
    const update = jest.fn().mockResolvedValue({});
    const tx = {
      repairIssue: {
        findMany: jest.fn().mockResolvedValue([{ id: '1', steps: [] }]),
        update,
      },
      timeEntry: { findMany: jest.fn().mockResolvedValue(entries) },
    };
    await writeLoggedHours(tx as never, 'ticket', NOW);
    return update;
  };

  it("stores each issue's share", async () => {
    const update = await run([entry('09:00', '11:00')]);
    expect(update).toHaveBeenCalledWith({
      where: { id: '1' },
      data: { loggedHours: 2 },
    });
  });

  it('stores 0 when nothing was logged', async () => {
    const update = await run([]);
    expect(update).toHaveBeenCalledWith({
      where: { id: '1' },
      data: { loggedHours: 0 },
    });
  });
});
