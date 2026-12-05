import { pickRepeat } from './repeat-matcher';

const d = (day: number) => new Date(Date.UTC(2026, 10, day));

describe('pickRepeat (spec 0044 AC-49)', () => {
  it('returns null when nothing is the same fix or similar enough', () => {
    expect(
      pickRepeat([{ id: 'a', sameFix: false, sim: 0.39, closedAt: d(1) }]),
    ).toBeNull();
  });

  it('prefers the same fix over a closer description', () => {
    expect(
      pickRepeat([
        { id: 'sim', sameFix: false, sim: 0.9, closedAt: d(9) },
        { id: 'fix', sameFix: true, sim: 0, closedAt: d(2) },
      ]),
    ).toBe('fix');
  });

  it('takes the most recently closed ticket, then the higher similarity', () => {
    expect(
      pickRepeat([
        { id: 'old', sameFix: false, sim: 0.8, closedAt: d(3) },
        { id: 'new', sameFix: false, sim: 0.5, closedAt: d(8) },
      ]),
    ).toBe('new');
    expect(
      pickRepeat([
        { id: 'low', sameFix: false, sim: 0.5, closedAt: d(8) },
        { id: 'high', sameFix: false, sim: 0.7, closedAt: d(8) },
      ]),
    ).toBe('high');
  });
});
