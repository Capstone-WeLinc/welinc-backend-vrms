import {
  customRangeError,
  resolveRange,
  usedLabel,
  usedSummary,
  Use,
} from './knowledge-headline';

const use = (over: Partial<Use> = {}): Use => ({
  entryId: 'e',
  issueId: 'i',
  ticketId: 't',
  closedAt: new Date('2026-11-10T00:00:00Z'),
  followed: true,
  ...over,
});

describe('usedSummary', () => {
  it('counts every use, followed or not, with the newest close', () => {
    const uses = [
      use(),
      use({ followed: false, closedAt: new Date('2026-11-20T00:00:00Z') }),
      use({ followed: null }),
    ];
    expect(usedSummary(uses)).toEqual({
      uses: 3,
      lastUsedAt: new Date('2026-11-20T00:00:00Z'),
    });
    expect(usedSummary([])).toEqual({ uses: 0, lastUsedAt: null });
  });

  it('words the count', () => {
    expect(usedLabel(0)).toBe('Not used yet');
    expect(usedLabel(1)).toBe('Used on 1 repair');
    expect(usedLabel(23)).toBe('Used on 23 repairs');
  });
});

describe('resolveRange', () => {
  const now = new Date('2026-12-06T10:00:00Z');
  it('starts This year at Jan 1 in Manila', () => {
    expect(resolveRange('ytd', undefined, now).from?.toISOString()).toBe(
      '2025-12-31T16:00:00.000Z',
    );
  });
  it('keeps the presets', () => {
    expect(resolveRange('30d', undefined, now).from).toEqual(
      new Date('2026-11-06T10:00:00Z'),
    );
    expect(resolveRange('3m', undefined, now).from).toEqual(
      resolveRange('90d', undefined, now).from,
    );
    expect(resolveRange('all', undefined, now)).toEqual({
      from: null,
      to: null,
    });
  });
  it('includes both custom days, in Manila time', () => {
    const r = resolveRange(
      '12m',
      { from: '2026-07-01', to: '2026-12-06' },
      now,
    );
    expect(r.from?.toISOString()).toBe('2026-06-30T16:00:00.000Z');
    expect(r.to?.toISOString()).toBe('2026-12-06T16:00:00.000Z');
  });
});

describe('customRangeError', () => {
  it('accepts no range and a good range', () => {
    expect(customRangeError()).toBeNull();
    expect(customRangeError('2026-07-01', '2026-07-01')).toBeNull();
  });
  it('rejects half a range, a made up day, a backwards range and a huge one', () => {
    expect(customRangeError('2026-07-01')).toMatch(/both/);
    expect(customRangeError('2026-02-30', '2026-03-01')).toMatch(/real/);
    expect(customRangeError('2026-08-01', '2026-07-01')).toMatch(/after/);
    expect(customRangeError('2020-01-01', '2026-12-01')).toMatch(/at most/);
  });
});
