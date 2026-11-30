import { PrismaClient, Vehicle } from '@prisma/client';
import type { Problem } from './catalog';
import { around, between, manilaMonth } from './random';

// Spec 0032 (AC-5, AC-5a, AC-8, AC-8a): the seed builds history on the trucks VMMS owns. It reads
// them as the fleet link and the fleet sync wrote them and never writes a truck's own fields.

export const NO_FLEET =
  "No linked trucks with a garage. Run VMMS's seed and `npm run fleet:link -- --confirm` first.";

export type SizeClass = 'small' | 'big';

/** A linked truck plus the facts its history is built from, fixed per truck by the seed. */
export type FleetTruck = {
  vehicle: Vehicle;
  garage: string;
  size: SizeClass;
  /** Average kilometres a working day, from the size class (AC-8a). */
  kmPerDay: number;
};

// VMMS writes Light, Medium or Heavy Duty (`truckSizeCategory`); only Light Duty is a small truck
const SMALL_CLASSES = /^light/i;

/** AC-8a: a truck with no size class uses the small truck mix. */
export function sizeClass(category: string | null): SizeClass {
  const name = category?.trim() ?? '';
  return !name || SMALL_CLASSES.test(name) ? 'small' : 'big';
}

const KM_PER_DAY: Record<SizeClass, [number, number]> = {
  small: [90, 130],
  big: [150, 250],
};

/** The linked, active trucks with a garage, in plate order (so a run is repeatable). */
export async function linkedTrucks(prisma: PrismaClient) {
  const rows = await prisma.vehicle.findMany({
    where: { vmmsVehicleId: { not: null }, isActive: true, deletedAt: null },
    include: { garage: true },
    orderBy: { plateNumber: 'asc' },
  });
  const usable = rows.filter((v) => v.garage);
  for (const v of rows.filter((x) => !x.garage)) {
    console.log(`  Skipped ${v.plateNumber}: linked but has no garage`);
  }
  return usable;
}

/** Fixes each truck's size class and km per day from the seeded generator. */
export function fleetFacts(
  trucks: Awaited<ReturnType<typeof linkedTrucks>>,
): FleetTruck[] {
  return trucks.map(({ garage, ...vehicle }) => {
    const size = sizeClass(vehicle.truckSizeCategory);
    return {
      vehicle,
      garage: garage!.name,
      size,
      kmPerDay: Math.round(between(...KM_PER_DAY[size])),
    };
  });
}

// ── Rates (AC-8): reasoned, not even ────────────────────────────────────────

/**
 * How many trucks are in the shop at the time of the run: about one in ten (`r` between 8 and
 * 12%), raised toward one truck per open status (5) but never above 15% of the fleet, and at
 * least 1. 6 trucks give 1, 20 give 3, 36 give 5.
 */
export function inShopCount(trucks: number) {
  if (trucks === 0) return 0;
  const r = between(0.08, 0.12);
  return Math.max(
    1,
    Math.round(trucks * r),
    Math.min(OPEN_ORDER.length, Math.floor(trucks * 0.15)),
  );
}

/** AC-9: the open statuses the in shop trucks show, in pick order (by how long shops sit in each). */
export const OPEN_ORDER = [
  'IN_PROGRESS',
  'ON_HOLD',
  'FOR_VERIFICATION',
  'ASSIGNED',
  'OPEN',
] as const;
export type OpenStatus = (typeof OPEN_ORDER)[number];

/** June to October, the rainy season: brakes, lights and wiring fail more. */
export const rainySeason = (t: number) => {
  const m = manilaMonth(t);
  return m >= 5 && m <= 9;
};

/**
 * How much sooner a truck comes back, as a factor on the days between visits (below 1 is more
 * often): high kilometre (older) trucks wear faster, and the busiest garage's trucks run the most
 * trips. Tuned so a truck gets about 8 to 11 tickets a year (AC-8).
 */
export function visitFactor(truck: FleetTruck, busiestGarage: string) {
  const km = truck.vehicle.odometer;
  const wear =
    km > 250_000 ? 0.85 : km > 150_000 ? 0.92 : km < 60_000 ? 1.1 : 1;
  const garage = truck.garage === busiestGarage ? 0.95 : 1;
  return wear * garage;
}

/** Days until the next visit: about 40 days on average, shorter in the rains. */
export function daysUntilNextVisit(
  truck: FleetTruck,
  busiestGarage: string,
  t: number,
) {
  const season = rainySeason(t) ? 0.85 : 1;
  return around(14, 66) * visitFactor(truck, busiestGarage) * season;
}

/** Problem weights by size class and season (AC-8, AC-8a). */
export function problemWeight(p: Problem, size: SizeClass, at: number) {
  let w = p.weight;
  if (size === 'small') {
    // City runs with light loads: brakes, suspension and electrical
    if (['Brakes', 'Suspension', 'Electrical'].includes(p.category)) w *= 1.4;
  } else {
    // Heavy loads: brakes (air brakes on the big ones), clutch and tyres
    if (p.category === 'Brakes') w *= 1.3;
    if (p.category === 'Transmission') w *= 1.7;
    if (p.key === 'tire') w *= 1.8;
  }
  if (rainySeason(at) && (p.category === 'Brakes' || p.key === 'lights')) {
    w *= 1.5;
  }
  return w;
}

/**
 * AC-8: the trucks in the shop today, in pick order (the order AC-9's statuses go to). From 3 in
 * the shop, the most worn truck of each garage comes first (garages by name); the rest follow by
 * the visit factor weights, most worn first, ties by plate.
 */
export function pickInShop(
  trucks: FleetTruck[],
  busiestGarage: string,
): FleetTruck[] {
  const want = inShopCount(trucks.length);
  const ranked = [...trucks].sort(
    (a, b) =>
      visitFactor(a, busiestGarage) - visitFactor(b, busiestGarage) ||
      a.vehicle.plateNumber.localeCompare(b.vehicle.plateNumber),
  );
  const picked: FleetTruck[] = [];
  if (want >= 3) {
    const garages = [...new Set(trucks.map((t) => t.garage))].sort();
    for (const g of garages) {
      const first = ranked.find((t) => t.garage === g);
      if (first && picked.length < want) picked.push(first);
    }
  }
  for (const t of ranked) {
    if (picked.length >= want) break;
    if (!picked.includes(t)) picked.push(t);
  }
  return picked;
}

/** The garage with the most linked trucks (the first by name on a tie). */
export function busiestGarage(trucks: FleetTruck[]) {
  const counts = new Map<string, number>();
  for (const t of trucks) counts.set(t.garage, (counts.get(t.garage) ?? 0) + 1);
  return (
    [...counts.entries()].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    )[0]?.[0] ?? ''
  );
}

// ── Crews (AC-8b) ───────────────────────────────────────────────────────────

/** A truck's share of the garage work: Light Duty (or no class) 1, Medium 1.5, Heavy 2. */
export function workload(category: string | null) {
  const name = category?.trim().toLowerCase() ?? '';
  if (name.startsWith('heavy')) return 2;
  if (name.startsWith('medium')) return 1.5;
  return 1;
}

/**
 * AC-8b: how many mechanics each garage with trucks gets, by its share of the workload, largest
 * remainder first (ties by name), then raised to its floor (at least 2 while mechanics last, and
 * never fewer than its demo logins), taking from the garage with the most places above its floor.
 */
export function crewSizes(
  trucks: FleetTruck[],
  mechanics: number,
  demoAt: Map<string, number>,
): Map<string, number> {
  const load = new Map<string, number>();
  for (const t of trucks)
    load.set(
      t.garage,
      (load.get(t.garage) ?? 0) + workload(t.vehicle.truckSizeCategory),
    );
  const names = [...load.keys()].sort();
  const total = names.reduce((s, g) => s + load.get(g)!, 0);
  const size = new Map<string, number>();
  const quota = names.map((g) => ({
    g,
    q: (mechanics * load.get(g)!) / total,
  }));
  for (const { g, q } of quota) size.set(g, Math.floor(q));
  let left = mechanics - [...size.values()].reduce((a, b) => a + b, 0);
  for (const { g } of [...quota].sort(
    (a, b) =>
      b.q - Math.floor(b.q) - (a.q - Math.floor(a.q)) || a.g.localeCompare(b.g),
  )) {
    if (left-- <= 0) break;
    size.set(g, size.get(g)! + 1);
  }
  const floor = (g: string) => Math.max(2, demoAt.get(g) ?? 0);
  for (const g of names) {
    while (size.get(g)! < floor(g)) {
      const donor = names
        .filter((d) => d !== g && size.get(d)! > floor(d))
        .sort(
          (a, b) =>
            size.get(b)! - floor(b) - (size.get(a)! - floor(a)) ||
            a.localeCompare(b),
        )[0];
      if (!donor) break;
      size.set(donor, size.get(donor)! - 1);
      size.set(g, size.get(g)! + 1);
    }
  }
  return size;
}
