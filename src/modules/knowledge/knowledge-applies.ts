import type { Prisma } from '@prisma/client';
import { modelKey } from './knowledge-content';

// Spec 0044, AC-43: how a guide's Applies to meets a truck or a truck model.

export type Applies = {
  models: { makeKey: string; modelKey: string; label: string }[];
  pins: {
    vehicleId: string;
    plate: string;
    make: string | null;
    model: string;
    retired: boolean;
  }[];
};

export type Truck = { id: string; make: string | null; model: string };

export const truckKey = (t: { make: string | null; model: string }) =>
  `${modelKey(t.make)}|${modelKey(t.model)}`;

const listed = (a: Applies, key: string) =>
  a.models.some((m) => `${m.makeKey}|${m.modelKey}` === key);

const neutral = (a: Applies) => a.models.length === 0 && a.pins.length === 0;

/** 0 pinned to this truck, 1 its model listed, 2 no Applies to, 3 mismatch. Lower sorts first. */
export function bucket(a: Applies, truck: Truck | null): number {
  if (!truck) return 0;
  if (a.pins.some((p) => !p.retired && p.vehicleId === truck.id)) return 0;
  if (listed(a, truckKey(truck))) return 1;
  return neutral(a) ? 2 : 3;
}

/** The library's Truck model filter (AC-6). `key` is "make|model", lowercased. */
export function matchesModel(a: Applies, key: string): boolean {
  return (
    neutral(a) ||
    listed(a, key) ||
    a.pins.some((p) => !p.retired && truckKey(p) === key)
  );
}

/** A truck of the active fleet, as far as Applies to needs it. */
export type FleetTruck = Truck;

export async function loadFleet(
  db: Pick<Prisma.TransactionClient, 'vehicle'>,
): Promise<FleetTruck[]> {
  return db.vehicle.findMany({
    where: { isActive: true, deletedAt: null },
    select: { id: true, make: true, model: true },
  });
}

/**
 * How many fleet trucks a guide applies to: its listed models plus its pinned trucks, once each.
 * A guide with no Applies to covers the whole active fleet. A retired pin isn't in the fleet.
 */
export function countTrucks(a: Applies, fleet: FleetTruck[]): number {
  if (neutral(a)) return fleet.length;
  const pinned = new Set(
    a.pins.filter((p) => !p.retired).map((p) => p.vehicleId),
  );
  return fleet.filter((t) => pinned.has(t.id) || listed(a, truckKey(t))).length;
}
