import {
  PDFDocument,
  rgb,
  StandardFonts,
  type PDFFont,
  type PDFPage,
} from 'pdf-lib';
import { winAnsi } from '../../../shared/pdf-text';
import { cellText, type FileColumn, type FileRow } from './format';

// Spec 0041, AC-21: A4 landscape with a title, the filters in words, who exported it, the
// summary strip, the table with its header on each page and "Page n of N". The built in fonts
// have no peso sign, so money reads "PHP".

const WIDTH = 841.89;
const HEIGHT = 595.28;
const MARGIN = 32;
const SIZE = 8;
const LINE = 13;
const INK = rgb(0.1, 0.12, 0.16);
const MUTED = rgb(0.38, 0.42, 0.48);
const RULE = rgb(0.82, 0.84, 0.88);

export type PdfContent = {
  title: string;
  filters: string;
  exported: string;
  summary: { label: string; value: string }[];
  columns: FileColumn[];
  rows: FileRow[];
  totals: FileRow | null;
  /** Spec 0049, AC-24: a breakdown table printed after the main one */
  breakdown?: { title: string; columns: FileColumn[]; rows: FileRow[] } | null;
};

export function pdfCell(
  value: string | number | null,
  type: FileColumn['type'],
): string {
  if (value === null) return '';
  if (type === 'peso') {
    return `PHP ${Number(value).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  }
  if (type === 'percent') return `${value}%`;
  return cellText(value, type);
}

/** Cuts text to fit, ending in "..." */
function fit(text: string, font: PDFFont, width: number): string {
  const clean = winAnsi(text).replace(/\n/g, ' ');
  if (font.widthOfTextAtSize(clean, SIZE) <= width) return clean;
  let cut = clean;
  while (cut && font.widthOfTextAtSize(`${cut}...`, SIZE) > width) {
    cut = cut.slice(0, -1);
  }
  return `${cut}...`;
}

export async function buildReportPdf(content: PdfContent): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(winAnsi(content.title));
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const numeric = ['peso', 'int', 'decimal', 'percent'];

  let page: PDFPage;
  let y = 0;
  const text = (
    value: string,
    x: number,
    font = regular,
    size = SIZE,
    color = INK,
  ) => page.drawText(winAnsi(value), { x, y, size, font, color });

  const cells = (
    values: string[],
    font: PDFFont,
    columns = content.columns,
  ) => {
    const width = (WIDTH - 2 * MARGIN) / columns.length;
    columns.forEach((c, i) => {
      const value = fit(values[i], font, width - 6);
      const x = MARGIN + i * width;
      const right = numeric.includes(c.type)
        ? width - 6 - font.widthOfTextAtSize(value, SIZE)
        : 0;
      text(value, x + right, font);
    });
    y -= LINE;
  };

  const header = (columns = content.columns) => {
    cells(
      columns.map((c) => c.label),
      bold,
      columns,
    );
    page.drawLine({
      start: { x: MARGIN, y: y + LINE - 4 },
      end: { x: WIDTH - MARGIN, y: y + LINE - 4 },
      color: RULE,
      thickness: 0.7,
    });
  };

  const newPage = () => {
    page = doc.addPage([WIDTH, HEIGHT]);
    y = HEIGHT - MARGIN - 10;
  };

  newPage();
  text(content.title, MARGIN, bold, 14);
  y -= 18;
  text(content.filters.slice(0, 220), MARGIN, regular, SIZE, MUTED);
  y -= LINE;
  text(content.exported, MARGIN, regular, SIZE, MUTED);
  y -= 20;
  content.summary.forEach((tile, i) => {
    const x = MARGIN + i * 170;
    text(tile.label, x, regular, SIZE, MUTED);
    page.drawText(winAnsi(tile.value), {
      x,
      y: y - 14,
      size: 12,
      font: bold,
      color: INK,
    });
  });
  y -= 36;
  header();

  const line = (row: FileRow, font: PDFFont, columns = content.columns) => {
    if (y < MARGIN + LINE) {
      newPage();
      header(columns);
    }
    cells(
      columns.map((c) => pdfCell(row[c.id] ?? null, c.type)),
      font,
      columns,
    );
  };
  for (const row of content.rows) line(row, regular);
  if (content.totals) line(content.totals, bold);

  // Spec 0049, AC-24: the breakdown as its own section, its title kept with its header
  const extra = content.breakdown;
  if (extra) {
    if (y < MARGIN + LINE * 4) newPage();
    else y -= LINE;
    text(extra.title, MARGIN, bold, 11);
    y -= 18;
    header(extra.columns);
    for (const row of extra.rows) line(row, regular, extra.columns);
  }

  const pages = doc.getPages();
  pages.forEach((p, i) => {
    p.drawText(`Page ${i + 1} of ${pages.length}`, {
      x: WIDTH - MARGIN - 60,
      y: MARGIN - 16,
      size: SIZE,
      font: regular,
      color: MUTED,
    });
  });
  return doc.save();
}
