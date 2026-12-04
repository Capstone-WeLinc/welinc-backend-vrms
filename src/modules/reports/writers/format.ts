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
    default:
      return String(value);
  }
}
