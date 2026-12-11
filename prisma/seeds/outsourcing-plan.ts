// Spec 0038, AC-8: the pure part of the outsourced history seed (how many jobs in which state,
// which shop does what, what it costs), kept apart from the database so it can be tested.

/** The seed's own shops, used only when VMMS's route 8 doesn't answer at seed time (a local run without VMMS). */
export type SeedShop = {
  id: string;
  name: string;
  contactPerson: string | null;
  phone: string | null;
  address: string | null;
};

/** One per shop kind, in the order of `ShopKind`'s `shop` index. */
export const STAND_IN_SHOPS: SeedShop[] = [
  {
    id: '6f1c2a8e-4b1d-4c55-9a51-0c3e7b9d1a01',
    name: 'Bulacan Diesel Works',
    contactPerson: 'Rogelio Manalastas',
    phone: '0917 845 2231',
    address: 'MacArthur Highway, Malolos, Bulacan',
  },
  {
    id: '6f1c2a8e-4b1d-4c55-9a51-0c3e7b9d1a02',
    name: 'Laguna Truck Body and Paint',
    contactPerson: 'Edna Villareal',
    phone: '0928 331 0476',
    address: 'National Highway, Calamba, Laguna',
  },
  {
    id: '6f1c2a8e-4b1d-4c55-9a51-0c3e7b9d1a03',
    name: 'Marikina Truck Aircon and Radiator',
    contactPerson: 'Danilo Ocampo',
    phone: '0919 602 7745',
    address: 'Sumulong Highway, Marikina City',
  },
  {
    id: '6f1c2a8e-4b1d-4c55-9a51-0c3e7b9d1a04',
    name: 'Valenzuela Fuel Injection Services',
    contactPerson: 'Arnel Bautista',
    phone: '0947 118 9024',
    address: 'McArthur Highway, Malinta, Valenzuela City',
  },
  {
    id: '6f1c2a8e-4b1d-4c55-9a51-0c3e7b9d1a05',
    name: 'North Luzon Truck Dealer Service Center',
    contactPerson: 'Service advisor desk',
    phone: '(044) 791 5520',
    address: 'NLEX Service Road, Meycauayan, Bulacan',
  },
];

/**
 * The job states AC-8 asks for. Open ones are today's trucks at a shop; the rest are history.
 * `returnedApproved` was returned once by the approver, then approved on the second close.
 */
export type JobIntent =
  | 'awaiting'
  | 'atShopLate'
  | 'atShopOnTime'
  | 'returnedApproved'
  | 'pulledBack'
  | 'cancelled'
  | 'closedApproved'
  | 'closed';

/**
 * Today's trucks at a shop. One only, so about a third of the fleet is in the shop for the demo;
 * the seed keeps the late and on time job shapes in the code, unused.
 */
export const OPEN_INTENTS: JobIntent[] = ['awaiting'];

/** One of each, before the plain closes. */
export const SPECIAL_HISTORY: JobIntent[] = [
  'returnedApproved',
  'pulledBack',
  'cancelled',
];

/**
 * About 12 in 100 tickets go to an outside shop. A Philippine fleet with its own garages keeps the
 * routine work (brakes, suspension, tires, batteries, PMS) and sends out what needs a dealer, a
 * machine shop, a test bench, a paint booth or an aircon bay. Those are the big jobs: at the
 * kinds' weights and costs below, a shop job averages about ₱26,000 against about ₱8,200 for an
 * in house ticket, so outside shops come to roughly 30% of repair spend (0.12 × 26k against
 * 0.88 × 8.2k), inside the quarter to a third such fleets report.
 */
export const OUTSOURCED_SHARE = 0.12;

/** Big jobs pass the ₱20,000 approval threshold; at these weights about 45% of plain closes do. */
export const APPROVED_SHARE = 0.45;

export type JobCounts = {
  /** Every job, open and history. */
  total: number;
  open: JobIntent[];
  special: JobIntent[];
  closedApproved: number;
  closed: number;
};

/**
 * How many jobs in which state. The total is 12% of the tickets, but never below one job per
 * state, so a small fleet still shows every state (its share comes out higher). Open jobs need a
 * truck with no open ticket.
 */
export function jobCounts(tickets: number, freeTrucks: number): JobCounts {
  const open = OPEN_INTENTS.slice(0, Math.max(0, freeTrucks));
  const special = [...SPECIAL_HISTORY];
  const fixed = open.length + special.length;
  // At least one plain close with and one without approval
  const total = Math.max(fixed + 2, Math.round(tickets * OUTSOURCED_SHARE));
  const rest = total - fixed;
  const closedApproved = Math.min(
    rest - 1,
    Math.max(1, Math.round(rest * APPROVED_SHARE)),
  );
  return {
    total,
    open,
    special,
    closedApproved,
    closed: rest - closedApproved,
  };
}

/** A kind of outside work: which shop does it, why, how long and what it costs. */
export type Specialty = {
  key: 'aircon' | 'injection' | 'dealer' | 'body' | 'engine';
  /** Index into STAND_IN_SHOPS. */
  shop: number;
  /** Picks the matching shop out of VMMS's list by name. */
  vmmsName: RegExp;
  /** Share of the shop jobs of this kind, in percent. */
  weight: number;
  /** Over the approval threshold (the jobs that need approval). */
  big: boolean;
  reason: string;
  reasonNote: string;
  promisedDays: [number, number];
  /** Final cost band, in pesos. */
  cost: [number, number];
  inspection: string;
};

export const AIRCON: Specialty = {
  key: 'aircon',
  shop: 2,
  vmmsName: /aircon|air con|radiator|cool/i,
  weight: 35,
  big: false,
  reason: 'Needs special equipment',
  reasonNote:
    'Needs a refrigerant recovery machine and a radiator flushing tank. We have neither.',
  promisedDays: [1, 3],
  cost: [7500, 19000],
  inspection:
    'Cab cools to 18°C in ten minutes; no coolant loss after a 20 km run.',
};
export const INJECTION: Specialty = {
  key: 'injection',
  shop: 3,
  vmmsName: /inject|fuel|calibrat/i,
  weight: 25,
  big: true,
  reason: 'Specialist work',
  reasonNote:
    'The injection pump and nozzles need calibrating on a test bench.',
  promisedDays: [3, 5],
  cost: [20500, 46000],
  inspection:
    'Idle steady, no black smoke on the climb test, fuel use back to normal.',
};
export const DEALER: Specialty = {
  key: 'dealer',
  shop: 4,
  vmmsName: /casa|dealer|motors|isuzu|hino|fuso/i,
  weight: 20,
  big: false,
  reason: 'Warranty',
  reasonNote:
    'Still under the dealer warranty. Opening it here would void it; the casa covers parts and labour.',
  promisedDays: [3, 7],
  // Warranty covers the repair; we pay fluids, consumables and the diagnostic fee
  cost: [1200, 3800],
  inspection:
    'Warranty repair done at the casa; warning lights off, charging and shifting normal.',
};
export const BODY: Specialty = {
  key: 'body',
  shop: 1,
  vmmsName: /body|paint|fabricat/i,
  weight: 15,
  big: true,
  reason: 'Body and paint',
  reasonNote: 'Door frame and panel work, then a repaint in a booth.',
  promisedDays: [6, 10],
  cost: [26000, 65000],
  inspection:
    'Doors and latches close clean, paint matched, seals hold in a hose test.',
};
export const ENGINE: Specialty = {
  key: 'engine',
  shop: 0,
  vmmsName: /diesel|engine|machine/i,
  weight: 5,
  big: true,
  reason: 'Specialist work',
  reasonNote:
    'Engine overhaul: the block and head need a machine shop (reboring, line boring, head resurfacing).',
  promisedDays: [8, 14],
  cost: [95000, 150000],
  inspection:
    'Started cold, ran an hour at temperature, compression even, no leaks or blow-by.',
};

export const SPECIALTIES: Specialty[] = [
  AIRCON,
  INJECTION,
  DEALER,
  BODY,
  ENGINE,
];

/** A truck still under the dealer warranty: under 100,000 km. */
export const WARRANTY_KM = 100_000;

/**
 * The kind of outside work a ticket's issues call for, or null for work the garage does itself
 * (brakes, suspension, tires, batteries, lights). Electrical and transmission faults go to the
 * dealer only while the truck is under warranty.
 */
export function specialtyFor(
  issues: { description: string; category: string | null }[],
  km: number,
): Specialty | null {
  for (const { description: d, category: c } of issues) {
    if (c === 'Cooling' || /aircon|air con|radiator|overheat/i.test(d))
      return AIRCON;
    if (/inject|black smoke|fuel use/i.test(d)) return INJECTION;
    if (/door|body|dent|panel|paint|bumper/i.test(d)) return BODY;
    if (c === 'Engine' && /oil|knock|compression|blow/i.test(d)) return ENGINE;
    if (
      km < WARRANTY_KM &&
      (c === 'Transmission' ||
        /alternator|starter|charging|warning light/i.test(d))
    ) {
      return DEALER;
    }
  }
  return null;
}

/** The kinds in a weighted, repeating order: 20 slots, each kind by its weight. */
export function kindRotation(big: boolean | null): Specialty[] {
  const kinds = SPECIALTIES.filter((k) => big == null || k.big === big);
  const slots: Specialty[] = [];
  const left = new Map(kinds.map((k) => [k.key, k.weight]));
  while ([...left.values()].some((w) => w > 0)) {
    for (const k of kinds) {
      const w = left.get(k.key)!;
      if (w > 0) {
        slots.push(k);
        left.set(k.key, w - 5);
      }
    }
  }
  return slots;
}

/** VMMS's shop for a kind: the one whose name fits, else by position. */
export function shopFor(spec: Specialty, shops: SeedShop[]): SeedShop {
  return (
    shops.find((s) => spec.vmmsName.test(s.name)) ??
    shops[spec.shop % shops.length]
  );
}

/** Other reasons a chief gives, so not every job reads the same. */
export const OTHER_REASONS: { reason: string; note: string }[] = [
  {
    reason: 'No mechanic free',
    note: 'Every bay is on preventive maintenance this week.',
  },
  {
    reason: 'Faster turnaround',
    note: 'The truck is booked for a delivery run on Monday.',
  },
];

/** A peso amount rounded to the nearest ₱50, the way shops quote. */
export function shopPeso(value: number): number {
  return Math.round(value / 50) * 50;
}

/** mulberry32: the seed's own stream, so the story's draws before it never move. */
export function streamFrom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MANILA = 8 * 3_600_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * The same instant moved into shop hours (08:00 to 17:00 Manila, Monday to Saturday), keeping its
 * minutes, so shop trips and closes land in a working day.
 */
export function inShopHours(t: number): number {
  let x = t;
  for (let guard = 0; guard < 4; guard++) {
    const dayStart = Math.floor((x + MANILA) / DAY) * DAY - MANILA;
    const into = x - dayStart;
    const minutes = into % HOUR;
    if (into < 8 * HOUR) x = dayStart + 8 * HOUR + minutes;
    else if (into >= 17 * HOUR) x = dayStart + DAY + 8 * HOUR + minutes;
    if (new Date(x + MANILA).getUTCDay() === 0) {
      x += DAY;
      continue;
    }
    return x;
  }
  return x;
}
