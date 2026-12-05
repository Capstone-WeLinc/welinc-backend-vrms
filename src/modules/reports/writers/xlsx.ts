import * as ExcelJS from 'exceljs';
import type { Writable } from 'node:stream';
import type { ColumnType } from '../report-types';
import { cellText, manilaWall, type FileColumn, type FileRow } from './format';

// Spec 0041, AC-20: typed cells, a frozen bold header with filter buttons, an About sheet and,
// for some reports, an Issues sheet. Rows are committed as they are written, so memory stays flat.

const FORMATS: Partial<Record<ColumnType, string>> = {
  date: 'yyyy-mm-dd',
  datetime: 'yyyy-mm-dd hh:mm',
  peso: '"₱"#,##0.00',
  percent: '0.0%',
  int: '0',
  decimal: '0.0',
};

export function xlsxValue(
  value: string | number | null,
  type: ColumnType,
): string | number | Date | null {
  if (value === null) return null;
  if (type === 'date' || type === 'datetime') return manilaWall(String(value));
  // Percent values are held in percent points
  if (type === 'percent') return Number(value) / 100;
  if (type === 'peso' || type === 'int' || type === 'decimal') {
    return Number(value);
  }
  // Written typed as a string, so Excel never reads it as a formula
  return cellText(value, type);
}

export class XlsxFile {
  private readonly book: ExcelJS.stream.xlsx.WorkbookWriter;
  private sheet?: ExcelJS.Worksheet;
  private columns: FileColumn[] = [];

  constructor(out: Writable) {
    this.book = new ExcelJS.stream.xlsx.WorkbookWriter({
      stream: out,
      useStyles: true,
    });
  }

  /** Starts a sheet with its header; the one before it is closed. */
  startSheet(name: string, columns: FileColumn[]) {
    this.sheet?.commit();
    this.columns = columns;
    this.sheet = this.book.addWorksheet(name, {
      views: [{ state: 'frozen', ySplit: 1 }],
    });
    this.sheet.columns = columns.map((c) => ({
      key: c.id,
      width: Math.max(14, c.label.length + 4),
      style: FORMATS[c.type] ? { numFmt: FORMATS[c.type] } : {},
    }));
    this.sheet.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: 1, column: columns.length },
    };
    const header = this.sheet.addRow(columns.map((c) => c.label));
    header.font = { bold: true };
    header.commit();
  }

  rows(rows: FileRow[], bold = false) {
    for (const row of rows) {
      const added = this.sheet!.addRow(
        this.columns.map((c) => xlsxValue(row[c.id] ?? null, c.type)),
      );
      if (bold) added.font = { bold: true };
      added.commit();
    }
  }

  async finish(about: [string, string][]) {
    this.sheet?.commit();
    const sheet = this.book.addWorksheet('About');
    sheet.columns = [{ width: 24 }, { width: 90 }];
    for (const [label, value] of about) {
      sheet.addRow([label, value]).commit();
    }
    sheet.commit();
    await this.book.commit();
  }
}
