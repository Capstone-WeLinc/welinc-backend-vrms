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

export type StoredFinding = {
  checklistItemId: string;
  label: string;
  note: string | null;
};

/** The referral's text as stored: trimmed, cut to the column, empty notes and remarks null. */
export function storedReferral(dto: RepairReferralDto) {
  return {
    vehiclePlate: cut(dto.vehiclePlate, PLATE_MAX),
    workOrderNumber: cut(dto.workOrderNumber, WO_MAX) || null,
    chiefMechanicRemarks: cut(dto.chiefMechanicRemarks, REMARKS_MAX) || null,
    findings: dto.findings.map((f): StoredFinding => ({
      checklistItemId: cut(f.checklistItemId, 100),
      label: cut(f.label, LABEL_MAX) || EMPTY_FINDING_LABEL,
      note: cut(f.note, NOTE_MAX) || null,
    })),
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
