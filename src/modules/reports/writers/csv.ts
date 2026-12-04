import type { ColumnType } from '../report-types';
import { cellText, type FileColumn, type FileRow } from './format';

// Spec 0041, AC-19: UTF-8 with a byte order mark, RFC 4180 quoting, and a formula injection
// guard on text cells. Typed numbers and dates are written raw.

const TEXT_TYPES: ColumnType[] = ['text', 'plate', 'status', 'priority'];
// Starts with = + - @ tab or carriage return, or with spaces followed by one of those
const FORMULA = /^ *[=+\-@\t\r]/;

export const CSV_BOM = '﻿';

function quote(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function csvCell(
  value: string | number | null,
  type: ColumnType,
): string {
  let text = cellText(value, type);
  if (TEXT_TYPES.includes(type) && FORMULA.test(text)) text = `'${text}`;
  return quote(text);
}

export function csvHeader(columns: FileColumn[]): string {
  return `${CSV_BOM}${columns.map((c) => csvCell(c.label, 'text')).join(',')}\r\n`;
}

export function csvRows(columns: FileColumn[], rows: FileRow[]): string {
  return rows
    .map(
      (row) =>
        `${columns.map((c) => csvCell(row[c.id] ?? null, c.type)).join(',')}\r\n`,
    )
    .join('');
}
