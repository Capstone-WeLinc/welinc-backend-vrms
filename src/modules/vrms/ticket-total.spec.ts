import { BadRequestException } from '@nestjs/common';
import { ticketTotal } from './ticket-total';

// covers: spec 0038, AC-6
describe('ticketTotal (spec 0038, AC-6)', () => {
  it('adds parts, labour and the outside shop cost', () => {
    expect(ticketTotal(1200.5, 800, 8000)).toBe(10000.5);
  });

  it('counts a null as 0', () => {
    expect(ticketTotal(null, 500, null)).toBe(500);
    expect(ticketTotal(null, null, '8000.00')).toBe(8000);
  });

  it('is null only when all three are null', () => {
    expect(ticketTotal(null, null, null)).toBeNull();
    expect(ticketTotal(undefined, null, undefined)).toBeNull();
    expect(ticketTotal(0, null, null)).toBe(0);
  });

  it('rounds to cents', () => {
    expect(ticketTotal(0.1, 0.2, null)).toBe(0.3);
  });
});

describe('ticketTotal limit', () => {
  it('refuses a total past the money column with a 400', () => {
    expect(() => ticketTotal(99_999_999, 1, null)).toThrow(BadRequestException);
    expect(ticketTotal(99_999_999, 0.99, null)).toBe(99_999_999.99);
  });
});
