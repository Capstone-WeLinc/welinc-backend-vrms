import {
  BODY,
  DEALER,
  ENGINE,
  inShopHours,
  kindRotation,
  OUTSOURCED_SHARE,
  shopFor,
  SPECIALTIES,
  WARRANTY_KM,
  jobCounts,
  OPEN_INTENTS,
  SPECIAL_HISTORY,
  specialtyFor,
  STAND_IN_SHOPS,
  streamFrom,
} from '../../prisma/seeds/outsourcing-plan';

// Spec 0038, AC-8: the outsourced history seed's plan
describe('jobCounts', () => {
  it('sends about 12% of a big fleet out, with every state', () => {
    const c = jobCounts(700, 10);
    expect(c.total).toBe(84);
    expect(c.open).toEqual(OPEN_INTENTS);
    expect(c.special).toEqual(SPECIAL_HISTORY);
    expect(c.open.length + c.special.length + c.closedApproved + c.closed).toBe(
      c.total,
    );
    // The big jobs pass the approval threshold: about 45% of the plain closes
    expect(c.closedApproved).toBe(36);
    expect(c.closed).toBe(44);
  });

  it('still shows every state on a small fleet', () => {
    const c = jobCounts(52, 4);
    // One truck at a shop today, so the demo fleet stays about a third in the shop
    expect(c.open).toEqual(['awaiting']);
    expect(c.closedApproved).toBeGreaterThanOrEqual(1);
    expect(c.closed).toBeGreaterThanOrEqual(1);
  });

  it('makes only as many trucks at a shop as there are free trucks', () => {
    expect(jobCounts(52, 1).open).toEqual(['awaiting']);
    expect(jobCounts(52, 0).open).toEqual([]);
  });
});

describe('specialtyFor', () => {
  const kind = (description: string, category: string | null, km = 150_000) =>
    specialtyFor([{ description, category }], km)?.key ?? null;

  it('sends out only what needs a dealer, machine shop, bench, booth or aircon bay', () => {
    expect(kind('Aircon not cooling, blows warm air.', 'General')).toBe(
      'aircon',
    );
    expect(kind('Radiator leaks at the top hose', 'Cooling')).toBe('aircon');
    expect(kind('Black smoke when accelerating', 'Engine')).toBe('injection');
    expect(kind('Rear cargo door latch broken', 'General')).toBe('body');
    expect(kind('Oil level drops a liter a week', 'Engine')).toBe('engine');
    // Routine work stays in house
    expect(kind('Brake pedal goes soft', 'Brakes')).toBeNull();
    expect(kind('Leaf spring cracked', 'Suspension')).toBeNull();
  });

  it('sends electrical and transmission faults to the dealer only under warranty', () => {
    const fault = 'Gear oil dripping at the transmission';
    expect(kind(fault, 'Transmission', WARRANTY_KM - 1)).toBe('dealer');
    expect(kind(fault, 'Transmission', WARRANTY_KM)).toBeNull();
  });
});

describe('shop costs', () => {
  it('make outside shops about a quarter to a third of repair spend at 12%', () => {
    const total = SPECIALTIES.reduce((n, k) => n + k.weight, 0);
    expect(total).toBe(100);
    const average = SPECIALTIES.reduce(
      (n, k) => n + (k.weight / 100) * ((k.cost[0] + k.cost[1]) / 2),
      0,
    );
    // Against about ₱8,200 for an in house ticket in the seeded story
    const share =
      (OUTSOURCED_SHARE * average) /
      (OUTSOURCED_SHARE * average + (1 - OUTSOURCED_SHARE) * 8200);
    expect(share).toBeGreaterThan(0.25);
    expect(share).toBeLessThan(0.34);
  });

  it('cycles the kinds by weight', () => {
    const small = kindRotation(false).map((k) => k.key);
    expect(small.filter((k) => k === 'aircon')).toHaveLength(7);
    expect(small.filter((k) => k === 'dealer')).toHaveLength(4);
  });

  it("finds VMMS's matching shop by name, else by position", () => {
    const vmms = [
      { ...STAND_IN_SHOPS[0], id: 'x', name: 'Pampanga Body and Paint' },
    ];
    expect(shopFor(BODY, vmms).id).toBe('x');
    expect(shopFor(ENGINE, vmms).id).toBe('x');
    expect(shopFor(ENGINE, STAND_IN_SHOPS).name).toMatch(/Diesel/);
    expect(shopFor(DEALER, STAND_IN_SHOPS).name).toMatch(/Dealer/);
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

describe('streamFrom', () => {
  it('draw the same stream for the same seed', () => {
    const a = streamFrom(42);
    const b = streamFrom(42);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });
});
