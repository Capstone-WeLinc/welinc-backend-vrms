import type { ColumnType } from '../report-types';

// Spec 0041, AC-19 to AC-21: how a value reads in a file. All wall times are Philippine time.

export type FileColumn = { id: string; label: string; type: ColumnType };
export type FileRow = Record<string, string | number | null>;

const OFFSET_MS = 8 * 3_600_000;

/** The instant shifted so its UTC fields are the Manila wall clock. */
export function manilaWall(iso: string): Date {
  return new Date(new Date(iso).getTime() + OFFSET_MS);
}

export const manilaDate = (iso: string) =>
  manilaWall(iso).toISOString().slice(0, 10);

export const manilaDateTime = (iso: string) =>
  manilaWall(iso).toISOString().slice(0, 16).replace('T', ' ');

/** "IN_PROGRESS" as "In progress". */
export function codeLabel(code: string): string {
  const words = code.replace(/_/g, ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Spec 0049, AC-24: the web's `formatMinutesSpan` rule, so a file reads as the screen does:
 * "2 d 5 h", "3 d", "5 h 20 min", "2 h", "45 min".
 */
export function durationText(minutes: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(minutes) ? minutes : 0));
  const days = Math.floor(total / 1440);
  const hours = Math.floor((total % 1440) / 60);
  const mins = total % 60;
  if (days > 0) return hours > 0 ? `${days} d ${hours} h` : `${days} d`;
  if (hours > 0) return mins > 0 ? `${hours} h ${mins} min` : `${hours} h`;
  return `${mins} min`;
}

/** The plain text of a cell, numbers without separators; empty for null. */
export function cellText(
  value: string | number | null,
  type: ColumnType,
): string {
  if (value === null) return '';
  switch (type) {
    case 'date':
      return manilaDate(String(value));
    case 'datetime':
      return manilaDateTime(String(value));
    case 'status':
    case 'priority':
      return codeLabel(String(value));
    case 'duration':
      return durationText(Number(value));
    default:
      return String(value);
  }
}
