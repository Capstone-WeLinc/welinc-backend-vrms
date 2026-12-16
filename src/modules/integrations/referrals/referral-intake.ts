import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import type { RepairReferralDto } from './repair-referral.dto';

// Spec 0029 (child 0002): the pure parts of the referral intake.

const LABEL_MAX = 200;
const NOTE_MAX = 2000;
const REMARKS_MAX = 4000;
const WO_MAX = 40;
const PLATE_MAX = 20;
export const EMPTY_FINDING_LABEL = 'Finding';

/** JSON with every object's keys sorted, so the same body always hashes the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** SHA 256 of the canonical body as received, before any cutting. */
export const payloadHash = (body: unknown) =>
  createHash('sha256').update(canonicalJson(body)).digest('hex');

const cut = (value: string | null | undefined, max: number) => {
  const text = (value ?? '').trim();
  return text.length > max ? text.slice(0, max) : text;
};

/** Spec 0052, AC-5: a reading with its limits, as stored. */
export type StoredMeasurement = {
  label: string | null;
  unit: string | null;
  value: number;
  min: number | null;
  max: number | null;
};

/** Spec 0052, AC-5: what VMMS adds to a finding; a key is stored only when it has a value. */
export type FindingDetails = {
  mechanicNote?: string;
  expectedResult?: string;
  measurement?: StoredMeasurement;
  partsUsed?: string;
  quantity?: string;
};

export type StoredFinding = {
  checklistItemId: string;
  label: string;
  note: string | null;
} & FindingDetails;

/** The referral's text as stored: trimmed, cut to the column, empty notes and remarks null. */
export function storedReferral(dto: RepairReferralDto) {
  return {
    vehiclePlate: cut(dto.vehiclePlate, PLATE_MAX),
    workOrderNumber: cut(dto.workOrderNumber, WO_MAX) || null,
    chiefMechanicRemarks: cut(dto.chiefMechanicRemarks, REMARKS_MAX) || null,
    findings: dto.findings.map(
      (f): StoredFinding => ({
        checklistItemId: cut(f.checklistItemId, 100),
        label: cut(f.label, LABEL_MAX) || EMPTY_FINDING_LABEL,
        note: cut(f.note, NOTE_MAX) || null,
        ...storedFindingDetails(f),
      }),
    ),
  };
}

// ── Spec 0052: the lenient readers (AC-5 to AC-7). They never throw: a value of the wrong type
// becomes null, so a referral is never lost over a detail.

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_UTC_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PRIORITIES = ['HIGH', 'MEDIUM', 'LOW'] as const;
export type VmmsPriority = (typeof PRIORITIES)[number];

/** Text trimmed and cut; anything that is not a non empty string is null. */
export function leanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  return cut(value, max) || null;
}

/** A finite number, else null (a string, NaN, Infinity, null all become null). */
export function leanNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** AC-5: a measurement with a finite value, else null (dropped). */
export function storedMeasurement(value: unknown): StoredMeasurement | null {
  if (!isPlainObject(value)) return null;
  const reading = leanNumber(value.value);
  if (reading === null) return null;
  return {
    label: leanText(value.label, 100),
    unit: leanText(value.unit, 30),
    value: reading,
    min: leanNumber(value.min),
    max: leanNumber(value.max),
  };
}

/** AC-5: the finding's new keys, only those with a value. */
export function storedFindingDetails(
  finding: Record<string, unknown> | object,
): FindingDetails {
  const f = finding as Record<string, unknown>;
  const details: FindingDetails = {
    mechanicNote: leanText(f.mechanicNote, 2000) ?? undefined,
    expectedResult: leanText(f.expectedResult, 500) ?? undefined,
    measurement: storedMeasurement(f.measurement) ?? undefined,
    partsUsed: leanText(f.partsUsed, 200) ?? undefined,
    quantity: leanText(f.quantity, 20) ?? undefined,
  };
  return Object.fromEntries(
    Object.entries(details).filter(([, v]) => v !== undefined),
  ) as FindingDetails;
}

/** Spec 0052, AC-6: the inspection as stored in `Referral.details`. */
export type StoredInspection = {
  scheduleTitle: string | null;
  checklistType: string | null;
  checklistVersion: number | null;
  priority: VmmsPriority | null;
  mechanicName: string | null;
  chiefMechanicName: string | null;
  outsourcedProvider: string | null;
  garageId: string | null;
  inspectedAt: string | null;
  mechanicRemarks: string | null;
};

/** Spec 0052, AC-7: a fuel anomaly's fill up as stored in `Referral.details.fuel`. */
export type StoredFuel = {
  entryDate: string | null;
  liters: number | null;
  stationName: string | null;
  efficiencyKmPerL: number | null;
  rollingAverageKmPerL: number | null;
  thresholdPercent: number | null;
  filledBy: string | null;
};

/** What `Referral.details` holds: the inspection's fields, or `fuel` on a fuel anomaly. */
export type ReferralDetails = Partial<StoredInspection> & {
  fuel?: StoredFuel;
};

/** An ISO 8601 time with a zone, as UTC; anything else is null. */
export function leanInstant(value: unknown): string | null {
  if (typeof value !== 'string' || !ISO_UTC_RE.test(value.trim())) return null;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** A real calendar day as `YYYY-MM-DD`; anything else is null. */
export function leanDay(value: unknown): string | null {
  if (typeof value !== 'string' || !DATE_RE.test(value.trim())) return null;
  const day = value.trim();
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(day)
    ? day
    : null;
}

const allNull = (record: Record<string, unknown>) =>
  Object.values(record).every((v) => v === null);

/** AC-6: null when it is missing, not an object, or carries nothing usable. */
export function storedInspection(value: unknown): StoredInspection | null {
  if (!isPlainObject(value)) return null;
  const version = value.checklistVersion;
  const stored: StoredInspection = {
    scheduleTitle: leanText(value.scheduleTitle, 100),
    checklistType: leanText(value.checklistType, 100),
    checklistVersion:
      typeof version === 'number' && Number.isSafeInteger(version)
        ? version
        : null,
    priority: PRIORITIES.includes(value.priority as VmmsPriority)
      ? (value.priority as VmmsPriority)
      : null,
    mechanicName: leanText(value.mechanicName, 100),
    chiefMechanicName: leanText(value.chiefMechanicName, 100),
    outsourcedProvider: leanText(value.outsourcedProvider, 150),
    garageId:
      typeof value.garageId === 'string' && UUID_RE.test(value.garageId)
        ? value.garageId.toLowerCase()
        : null,
    inspectedAt: leanInstant(value.inspectedAt),
    mechanicRemarks: leanText(value.mechanicRemarks, REMARKS_MAX),
  };
  return allNull(stored) ? null : stored;
}

/** AC-7: null when it is missing, not an object, or carries nothing usable. */
export function storedFuel(value: unknown): StoredFuel | null {
  if (!isPlainObject(value)) return null;
  const stored: StoredFuel = {
    entryDate: leanDay(value.entryDate),
    liters: leanNumber(value.liters),
    stationName: leanText(value.stationName, 100),
    efficiencyKmPerL: leanNumber(value.efficiencyKmPerL),
    rollingAverageKmPerL: leanNumber(value.rollingAverageKmPerL),
    thresholdPercent: leanNumber(value.thresholdPercent),
    filledBy: leanText(value.filledBy, 100),
  };
  return allNull(stored) ? null : stored;
}

/**
 * AC-4, AC-6 and AC-7: `Referral.details`. An inspection keeps `inspection`, a fuel anomaly keeps
 * `fuel`; the other one is ignored. Null when nothing came.
 */
export function storedDetails(dto: RepairReferralDto): ReferralDetails | null {
  if (dto.source === 'FUEL_ANOMALY') {
    const fuel = storedFuel(dto.fuel);
    return fuel ? { fuel } : null;
  }
  return storedInspection(dto.inspection);
}

/** At most this many photos are kept per referral (AC-2). */
export const MAX_REFERRAL_PHOTOS = 20;

export type KeptPhoto = {
  vmmsPhotoId: string;
  checklistItemId: string;
  checklistLabel: string;
  fileName: string;
  position: number;
};

/** A photo's name: path parts and control characters removed, cut to 255. */
function photoName(value: string): string {
  const last = value.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const name = last.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (name || 'photo').slice(0, 255);
}

/**
 * AC-1, AC-2 and AC-4: the photos VRMS keeps. A photo whose item is not one of the findings, and a
 * repeat of a photo id, are left out; then the first 20 in body order. `eligible` counts the
 * photos before that cut, for "20 of 27". A fuel anomaly keeps none.
 */
export function keptPhotos(
  dto: RepairReferralDto,
  findings: StoredFinding[],
): { kept: KeptPhoto[]; eligible: number } {
  if (dto.source === 'FUEL_ANOMALY' || !dto.photos?.length) {
    return { kept: [], eligible: 0 };
  }
  const labels = new Map<string, string>();
  for (const f of findings) {
    const key = f.checklistItemId.toLowerCase();
    if (!labels.has(key)) labels.set(key, f.label);
  }
  const seen = new Set<string>();
  const eligible: Omit<KeptPhoto, 'position'>[] = [];
  for (const photo of dto.photos) {
    const id = photo.photoId.toLowerCase();
    const item = photo.checklistItemId.toLowerCase();
    const label = labels.get(item);
    if (label === undefined || seen.has(id)) continue;
    seen.add(id);
    eligible.push({
      vmmsPhotoId: id,
      checklistItemId: item,
      checklistLabel: label,
      fileName: photoName(photo.fileName),
    });
  }
  return {
    kept: eligible
      .slice(0, MAX_REFERRAL_PHOTOS)
      .map((p, position) => ({ ...p, position })),
    eligible: eligible.length,
  };
}

/**
 * Spec 0029 (child 0005), AC-30: an inspection referral names its schedule and work order; a
 * fuel anomaly referral names its fuel transaction and no schedule (the work order is optional).
 * The table's CHECK holds the same rule. Null when the body is fine.
 */
export function referralSourceProblem(
  dto: RepairReferralDto,
): BadRequestException | null {
  const fuel = dto.source === 'FUEL_ANOMALY';
  const missing = fuel
    ? [!dto.fuelTransactionId && 'fuelTransactionId']
    : [
        !dto.maintenanceScheduleId && 'maintenanceScheduleId',
        !dto.workOrderNumber?.trim() && 'workOrderNumber',
      ];
  const fields = missing.filter((f): f is string => !!f);
  if (fuel && dto.maintenanceScheduleId) {
    return new BadRequestException({
      statusCode: 400,
      code: 'REFERRAL_SOURCE_MISMATCH',
      message: 'A fuel anomaly referral has no maintenanceScheduleId.',
    });
  }
  if (!fuel && dto.fuelTransactionId) {
    return new BadRequestException({
      statusCode: 400,
      code: 'REFERRAL_SOURCE_MISMATCH',
      message: 'Only a fuel anomaly referral has a fuelTransactionId.',
    });
  }
  if (fields.length === 0) return null;
  return new BadRequestException({
    statusCode: 400,
    code: 'REFERRAL_SOURCE_MISMATCH',
    message: `A ${fuel ? 'fuel anomaly' : 'inspection'} referral needs ${fields.join(' and ')}.`,
  });
}

/**
 * AC-30: the name a referral goes by in audit rows, BMS reasons and logs. A fuel anomaly
 * referral may come with no work order.
 */
export function referralLabel(referral: {
  workOrderNumber: string | null;
}): string {
  return referral.workOrderNumber ?? 'VMMS fuel anomaly';
}
