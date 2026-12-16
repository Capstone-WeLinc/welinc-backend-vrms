import type { BmsLastTrip } from '../integrations/bms/bms-schedule.client';
import { LICENSE_PATTERN } from './dto/create-repair.dto';

// Spec 0052, AC-38 to AC-41: which driver a new ticket starts with. Pure, so the rules are
// tested without a database or BMS.

export type DriverCandidate = {
  id: string;
  name: string;
  licenseNumber: string;
};

export type LastTrip = {
  driverId: string | null;
  name: string;
  licenseNumber: string | null;
  endedAt: string;
  bookingNumber: string;
};

export type LastTicket = {
  driverId: string;
  name: string;
  licenseNumber: string;
  at: string;
  repairNumber: string;
};

export type Prefill = 'LAST_TRIP' | 'LAST_TICKET' | null;

const nameKey = (name: string) =>
  name.trim().replace(/\s+/g, ' ').toLowerCase();
const licenseKey = (license: string) => license.trim().toUpperCase();

/**
 * AC-41: a BMS driver against VRMS's active drivers: by license first, else by a name that
 * matches exactly one driver. Two name matches, or none, are no match (null).
 */
export function matchBmsDriver(
  trip: Pick<BmsLastTrip, 'driverName' | 'licenseNumber'>,
  active: readonly DriverCandidate[],
): DriverCandidate | null {
  if (trip.licenseNumber?.trim()) {
    const key = licenseKey(trip.licenseNumber);
    const byLicense = active.find((d) => licenseKey(d.licenseNumber) === key);
    if (byLicense) return byLicense;
  }
  const key = nameKey(trip.driverName);
  const byName = active.filter((d) => nameKey(d.name) === key);
  return byName.length === 1 ? byName[0] : null;
}

/** AC-41: the license goes to the web only in VRMS's LTO format. */
export function webLicense(license: string | null): string | null {
  const key = license ? licenseKey(license) : '';
  return LICENSE_PATTERN.test(key) ? key : null;
}

/** AC-39: the trip as the route answers it, or null when it ended after T. */
export function tripAt(
  trip: BmsLastTrip | null | undefined,
  moment: Date,
  active: readonly DriverCandidate[],
): LastTrip | null {
  if (!trip || Date.parse(trip.endedAt) > moment.getTime()) return null;
  const match = matchBmsDriver(trip, active);
  return {
    driverId: match?.id ?? null,
    name: match?.name ?? trip.driverName,
    licenseNumber: match
      ? webLicense(match.licenseNumber)
      : webLicense(trip.licenseNumber),
    endedAt: trip.endedAt,
    bookingNumber: trip.bookingNumber,
  };
}

/** AC-40: the newer of the two wins; a tie goes to the ticket. */
export function pickPrefill(
  lastTrip: Pick<LastTrip, 'endedAt'> | null,
  lastTicket: Pick<LastTicket, 'at'> | null,
): Prefill {
  if (
    lastTrip &&
    (!lastTicket || Date.parse(lastTrip.endedAt) > Date.parse(lastTicket.at))
  ) {
    return 'LAST_TRIP';
  }
  return lastTicket ? 'LAST_TICKET' : null;
}
