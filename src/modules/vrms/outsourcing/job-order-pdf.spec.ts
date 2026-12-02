import { PDFDocument, StandardFonts } from 'pdf-lib';
import {
  authorizationText,
  buildJobOrderPdf,
  type JobOrderContent,
  pesoText,
  winAnsi,
  wrapText,
} from './job-order-pdf';

// covers: spec 0038, 0002 AC-24 and AC-25 (the job order PDF)

const content = (over: Partial<JobOrderContent> = {}): JobOrderContent => ({
  number: 'REP-20261203-K7Q2-S1',
  sentAt: new Date('2026-12-03T01:30:00.000Z'),
  garageName: 'Valenzuela Garage',
  shop: {
    name: 'Pampanga Truck Care',
    contactPerson: null,
    phone: null,
    address: null,
  },
  truck: {
    plate: 'NAB 4321',
    model: 'Isuzu Giga',
    type: 'Tractor head',
    odometerKm: 182_400,
  },
  repairNumber: 'REP-20261203-K7Q2',
  workRequested: 'Issue 1: Worn pads\nIssue 2: Leaking hub seal',
  expectedAt: new Date('2026-12-06T09:00:00.000Z'),
  authorizedAmount: 20000,
  sentByName: 'Ria Santos',
  ...over,
});

describe('job order text (AC-24, AC-25)', () => {
  it('prints money as PHP with two decimals', () => {
    expect(pesoText(20000)).toBe('PHP 20,000.00');
    expect(pesoText(1234.5)).toBe('PHP 1,234.50');
  });

  it('prints the authorization, or the call first line without one', () => {
    expect(authorizationText(20000)).toBe(
      'Authorized up to PHP 20,000.00. Call WeLinc before any work beyond this amount.',
    );
    expect(authorizationText(null)).toBe(
      'No amount authorized yet. Call WeLinc with a quote before starting work.',
    );
  });

  it('turns what the built in font cannot draw into "?", keeping Latin-1 and line breaks', () => {
    expect(winAnsi('Ñiño café – “ok” €5')).toBe('Ñiño café – “ok” €5');
    expect(winAnsi('Brakes 🚚 done')).toBe('Brakes ? done');
    expect(winAnsi('车 Lorry')).toBe('? Lorry');
    expect(winAnsi('a\tb\nc')).toBe('a b\nc');
  });

  it('wraps long text, cutting a word wider than the line', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const lines = wrapText(
      `${'word '.repeat(40)}\n${'x'.repeat(200)}`,
      font,
      10,
      200,
    );
    expect(lines.length).toBeGreaterThan(4);
    for (const line of lines) {
      expect(font.widthOfTextAtSize(line, 10)).toBeLessThanOrEqual(200);
    }
  });
});

describe('buildJobOrderPdf (AC-24)', () => {
  it('builds a one page A4 PDF', async () => {
    const pdf = await buildJobOrderPdf(content());
    const doc = await PDFDocument.load(pdf);
    expect(doc.getPageCount()).toBe(1);
    const { width, height } = doc.getPage(0).getSize();
    expect([Math.round(width), Math.round(height)]).toEqual([595, 842]);
    expect(doc.getTitle()).toBe('Job order REP-20261203-K7Q2-S1');
  });

  it('runs onto a new page for long work, and never throws on emoji or other scripts', async () => {
    const pdf = await buildJobOrderPdf(
      content({
        workRequested: Array.from(
          { length: 80 },
          (_, i) => `Issue ${i + 1}: Replace the 🔧 part 车 on axle ${i}`,
        ).join('\n'),
        authorizedAmount: null,
        shop: {
          name: 'Ñ Shop',
          contactPerson: 'Mang Jose',
          phone: '0917 555 0101',
          address: 'MacArthur Highway, San Fernando',
        },
        truck: {
          plate: 'NAB 4321',
          model: 'Giga',
          type: null,
          odometerKm: null,
        },
      }),
    );
    const doc = await PDFDocument.load(pdf);
    expect(doc.getPageCount()).toBeGreaterThan(1);
  });
});
