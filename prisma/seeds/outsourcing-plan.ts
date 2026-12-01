// Spec 0038, AC-8: the pure part of the outsourced history seed (how many jobs in which state,
// which shop does what, what it costs), kept apart from the database so it can be tested.

/** The four stand in shops, used when VMMS's route 8 doesn't answer at seed time (were STUB_SHOPS). */
export type SeedShop = {
  id: string;
  name: string;
  contactPerson: string | null;
  phone: string | null;
  address: string | null;
};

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
    name: 'Marikina Brake and Clutch Center',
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

/** Today's trucks at a shop, in the order they are made when few trucks are free. */
export const OPEN_INTENTS: JobIntent[] = [
  'awaiting',
  'atShopLate',
  'atShopOnTime',
];

/** One of each, before the plain closes. */
export const SPECIAL_HISTORY: JobIntent[] = [
  'returnedApproved',
  'pulledBack',
  'cancelled',
];

/** A fleet with its own garages sends about 7 in 100 tickets out (AC-8: 6 to 8%). */
export const OUTSOURCED_SHARE = 0.07;

export type JobCounts = {
  /** Every job, open and history. */
  total: number;
  open: JobIntent[];
  special: JobIntent[];
  closedApproved: number;
  closed: number;
};

/**
 * How many jobs in which state. The total is 7% of the tickets, but never below one job per state,
 * so a small fleet still shows every state. Open jobs need a truck with no open ticket. About a
 * quarter of the plain closes need approval: shop work on trucks often passes the default
 * ₱20,000 threshold (engine and body work), while brake and injector jobs stay under it.
 */
export function jobCounts(tickets: number, freeTrucks: number): JobCounts {
  const open = OPEN_INTENTS.slice(0, Math.max(0, freeTrucks));
  const special = [...SPECIAL_HISTORY];
  const fixed = open.length + special.length;
  // At least one plain close with and one without approval
  const total = Math.max(fixed + 2, Math.round(tickets * OUTSOURCED_SHARE));
  const rest = total - fixed;
  const closedApproved = Math.max(1, Math.round(rest * 0.25));
  return {
    total,
    open,
    special,
    closedApproved,
    closed: rest - closedApproved,
  };
}

/** What kind of shop a ticket's issues call for: an index into the shop list. */
export type Specialty = {
  /** Index into STAND_IN_SHOPS (VMMS's shops are mapped by the same index, wrapped). */
  shop: number;
  reason: string;
  reasonNote: string;
  promisedDays: [number, number];
  /** The cost band of a job that stays under the approval threshold, in pesos. */
  smallCost: [number, number];
  /** The band of a job that passes it. */
  bigCost: [number, number];
  inspection: string;
};

const BRAKES: Specialty = {
  shop: 2,
  reason: 'Needs special equipment',
  reasonNote: 'The drums need skimming on a brake lathe. We have none here.',
  promisedDays: [2, 3],
  smallCost: [6500, 18500],
  bigCost: [21500, 32000],
  inspection: 'Road tested with a full load. Stops straight, no pull.',
};
const INJECTION: Specialty = {
  shop: 3,
  reason: 'Specialist work',
  reasonNote: 'The injector pump needs calibrating on a test bench.',
  promisedDays: [3, 5],
  smallCost: [8500, 19500],
  bigCost: [24000, 41000],
  inspection: 'Idle steady, no black smoke on the climb test.',
};
const BODY: Specialty = {
  shop: 1,
  reason: 'Body and paint',
  reasonNote: 'Panel work and repaint need a paint booth.',
  promisedDays: [5, 8],
  smallCost: [9500, 19000],
  bigCost: [26000, 64000],
  inspection: 'Paint matched, doors and seals close clean.',
};
const ENGINE: Specialty = {
  shop: 0,
  reason: 'Specialist work',
  reasonNote: 'Engine work beyond what the bay can do in a day.',
  promisedDays: [4, 7],
  smallCost: [7500, 19500],
  bigCost: [28000, 86000],
  inspection: 'Started cold, ran 30 minutes at temperature, no leaks.',
};

/** Picks the shop kind from the issue descriptions and categories. */
export function specialtyFor(text: string): Specialty {
  if (/brake|clutch|drum|lining|wheel|hub|bearing/i.test(text)) return BRAKES;
  if (/inject|fuel|pump|smoke|diesel|hard starting/i.test(text)) {
    return INJECTION;
  }
  if (
    /body|paint|dent|door|mirror|windshield|glass|panel|rust|bumper|collision/i.test(
      text,
    )
  ) {
    return BODY;
  }
  return ENGINE;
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
