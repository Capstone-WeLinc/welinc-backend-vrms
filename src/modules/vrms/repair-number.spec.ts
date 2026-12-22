import { generateRepairNumber } from './repair-number';

describe('generateRepairNumber', () => {
  it('uses the Manila date, not the UTC date', () => {
    // 22:00 UTC on Dec 21 is 6 AM on Dec 22 in Manila
    expect(generateRepairNumber(new Date('2026-12-21T22:00:00Z'))).toMatch(
      /^REP-20261222-[A-Z0-9]+$/,
    );
    // 15:59 UTC is still Dec 21 at 11:59 PM in Manila
    expect(generateRepairNumber(new Date('2026-12-21T15:59:00Z'))).toMatch(
      /^REP-20261221-[A-Z0-9]+$/,
    );
  });
});
