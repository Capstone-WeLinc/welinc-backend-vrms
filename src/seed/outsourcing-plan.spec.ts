import {
  inShopHours,
  jobCounts,
  OPEN_INTENTS,
  SPECIAL_HISTORY,
  specialtyFor,
  STAND_IN_SHOPS,
  streamFrom,
} from '../../prisma/seeds/outsourcing-plan';
import { STUB_SHOPS } from '../modules/integrations/fleet/outside-shops.service';

// Spec 0038, AC-8: the outsourced history seed's plan
describe('jobCounts', () => {
  it('sends about 7% of a big fleet out, with every state', () => {
    const c = jobCounts(700, 10);
    expect(c.total).toBe(49);
    expect(c.open).toEqual(OPEN_INTENTS);
    expect(c.special).toEqual(SPECIAL_HISTORY);
    expect(c.open.length + c.special.length + c.closedApproved + c.closed).toBe(
      c.total,
    );
    // About a quarter of the plain closes needed approval
    expect(c.closedApproved).toBe(11);
    expect(c.closed).toBe(32);
  });

  it('still shows every state on a small fleet', () => {
    const c = jobCounts(52, 4);
    expect(c.open).toHaveLength(3);
    expect(c.closedApproved).toBeGreaterThanOrEqual(1);
    expect(c.closed).toBeGreaterThanOrEqual(1);
  });

  it('makes only as many trucks at a shop as there are free trucks', () => {
    expect(jobCounts(52, 1).open).toEqual(['awaiting']);
    expect(jobCounts(52, 0).open).toEqual([]);
  });
});

describe('specialtyFor', () => {
  it('sends each kind of work to the shop that does it', () => {
    const shop = (text: string) => STAND_IN_SHOPS[specialtyFor(text).shop].name;
    expect(shop('Brake pedal goes soft, drums worn')).toMatch(/Brake/);
    expect(shop('Black smoke and hard starting, injector leak')).toMatch(
      /Injection/,
    );
    expect(shop('Door dented, paint scraped')).toMatch(/Body/);
    expect(shop('Engine overheats on long climbs')).toMatch(/Diesel/);
  });
});

describe('inShopHours', () => {
  const manila = (iso: string) => Date.parse(`${iso}+08:00`);
  it('moves a night time to the next morning and a Sunday to Monday', () => {
    expect(inShopHours(manila('2026-12-02T21:15:00'))).toBe(
      manila('2026-12-03T08:15:00'),
    );
    // 2026-12-06 is a Sunday
    expect(inShopHours(manila('2026-12-06T10:00:00'))).toBe(
      manila('2026-12-07T10:00:00'),
    );
    expect(inShopHours(manila('2026-12-02T10:30:00'))).toBe(
      manila('2026-12-02T10:30:00'),
    );
  });
});

describe('the stand in shops', () => {
  it('keep the ids the app answers with while VMMS has no route 8', () => {
    expect(STAND_IN_SHOPS.map((s) => [s.id, s.name])).toEqual(
      STUB_SHOPS.map((s) => [s.id, s.name]),
    );
  });

  it('draw the same stream for the same seed', () => {
    const a = streamFrom(42);
    const b = streamFrom(42);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });
});
