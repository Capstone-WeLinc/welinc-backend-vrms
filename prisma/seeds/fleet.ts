import { PrismaClient, Vehicle } from '@prisma/client';
import type { Problem } from './catalog';
import { around, between, manilaMonth, random } from './random';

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

/** The share of the working fleet in the shop at the time of the run. */
export function inShopCount(trucks: number) {
  if (trucks === 0) return 0;
  return Math.max(1, Math.round(trucks * between(0.08, 0.12)));
}

/** June to October, the rainy season: brakes, lights and wiring fail more. */
export const rainySeason = (t: number) => {
  const m = manilaMonth(t);
  return m >= 5 && m <= 9;
};

/**
 * How much sooner a truck comes back, as a factor on the days between visits (below 1 is more
 * often): high kilometre trucks wear faster, and the busiest garage's trucks run the most trips.
 */
export function visitFactor(truck: FleetTruck, busiestGarage: string) {
  const km = truck.vehicle.odometer;
  const wear = km > 250_000 ? 0.7 : km > 150_000 ? 0.85 : km < 60_000 ? 1.2 : 1;
  const garage = truck.garage === busiestGarage ? 0.9 : 1;
  return wear * garage;
}

/** Days until the next visit: about a month on average, shorter in the rains. */
export function daysUntilNextVisit(
  truck: FleetTruck,
  busiestGarage: string,
  t: number,
) {
  const season = rainySeason(t) ? 0.8 : 1;
  return around(8, 55) * visitFactor(truck, busiestGarage) * season;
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

/** Picks the trucks that are in the shop today, high kilometre trucks first in line. */
export function pickInShop(trucks: FleetTruck[], busiestGarage: string) {
  const want = inShopCount(trucks.length);
  const pool = [...trucks];
  const picked = new Set<string>();
  while (picked.size < want && pool.length) {
    const weights = pool.map((t) => 1 / visitFactor(t, busiestGarage));
    let roll = random() * weights.reduce((a, b) => a + b, 0);
    let i = 0;
    for (; i < pool.length - 1; i++) {
      roll -= weights[i];
      if (roll <= 0) break;
    }
    picked.add(pool[i].vehicle.id);
    pool.splice(i, 1);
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
