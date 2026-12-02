import {
  PDFDocument,
  type PDFFont,
  type PDFPage,
  StandardFonts,
  rgb,
} from 'pdf-lib';

// Spec 0038 (0002 AC-24, AC-25): the job order a shop receives, built once at the send and kept as
// it was handed over. A4 portrait, built in Helvetica, long text wrapped onto new pages.

export type JobOrderContent = {
  number: string;
  sentAt: Date;
  garageName: string;
  shop: {
    name: string;
    contactPerson: string | null;
    phone: string | null;
    address: string | null;
  };
  truck: {
    plate: string;
    model: string;
    type: string | null;
    odometerKm: number | null;
  };
  repairNumber: string;
  workRequested: string;
  expectedAt: Date;
  /** Null when no amount was authorized, or the sender may not set one. */
  authorizedAmount: number | null;
  sentByName: string;
};

/** The extra characters of Windows-1252 (0x80 to 0x9F) that the built in fonts can draw. */
const CP1252_EXTRAS = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ'.split(''));

/**
 * AC-25: every string goes through here first. pdf-lib's built in fonts use WinAnsi and throw on
 * anything else (emoji, most non Latin scripts), so those become "?". Tabs and other control
 * characters become spaces; line breaks stay for the wrapper.
 */
export function winAnsi(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (ch === '\n') out += ch;
    else if (code < 0x20 || code === 0x7f) out += ' ';
    else if (code <= 0x7e || (code >= 0xa0 && code <= 0xff)) out += ch;
    else if (CP1252_EXTRAS.has(ch)) out += ch;
    else out += '?';
  }
  return out;
}

/** AC-25: "PHP 20,000.00"; the built in font has no peso sign. */
export function pesoText(amount: number): string {
  return `PHP ${amount.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/** Dates as the garage reads them, in Manila time. */
export function manilaText(at: Date): string {
  return new Intl.DateTimeFormat('en-PH', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(at);
}

/** AC-24: the authorization line, or the call first line when none was set. */
export function authorizationText(amount: number | null): string {
  return amount != null && amount > 0
    ? `Authorized up to ${pesoText(amount)}. Call WeLinc before any work beyond this amount.`
    : 'No amount authorized yet. Call WeLinc with a quote before starting work.';
}

/** Splits text into lines no wider than `width`, breaking long words too. */
export function wrapText(
  text: string,
  font: Pick<PDFFont, 'widthOfTextAtSize'>,
  size: number,
  width: number,
): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const word of paragraph.split(/ +/)) {
      const tryLine = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(tryLine, size) <= width) {
        line = tryLine;
        continue;
      }
      if (line) lines.push(line);
      // A word wider than the line is cut into pieces that fit
      let rest = word;
      while (font.widthOfTextAtSize(rest, size) > width) {
        let cut = rest.length - 1;
        while (
          cut > 1 &&
          font.widthOfTextAtSize(rest.slice(0, cut), size) > width
        ) {
          cut -= 1;
        }
        lines.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      line = rest;
    }
    lines.push(line);
  }
  return lines;
}

const A4: [number, number] = [595.28, 841.89];
const MARGIN = 56;
const BODY = 10.5;
const LEADING = 15;
const INK = rgb(0.1, 0.12, 0.16);
const MUTED = rgb(0.38, 0.42, 0.48);
const BLANK = '______________________________';

/** Builds the PDF. Pure apart from pdf-lib: the same content gives the same layout. */
export async function buildJobOrderPdf(
  content: JobOrderContent,
): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.setTitle(winAnsi(`Job order ${content.number}`));
  doc.setAuthor('WeLinc Logistics');
  doc.setCreationDate(content.sentAt);
  doc.setModificationDate(content.sentAt);
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const width = A4[0] - MARGIN * 2;

  let page: PDFPage = doc.addPage(A4);
  let y = A4[1] - MARGIN;

  const room = (needed: number) => {
    if (y - needed < MARGIN + 30) {
      page = doc.addPage(A4);
      y = A4[1] - MARGIN;
    }
  };
  const text = (
    value: string,
    opts: {
      font?: PDFFont;
      size?: number;
      color?: ReturnType<typeof rgb>;
      x?: number;
    } = {},
  ) => {
    const font = opts.font ?? regular;
    const size = opts.size ?? BODY;
    const x = opts.x ?? MARGIN;
    for (const line of wrapText(
      winAnsi(value),
      font,
      size,
      width - (x - MARGIN),
    )) {
      room(LEADING);
      page.drawText(line, { x, y, size, font, color: opts.color ?? INK });
      y -= size + 4.5;
    }
  };
  const gap = (h = 8) => {
    y -= h;
  };
  const label = (value: string) => {
    gap(6);
    text(value.toUpperCase(), { font: bold, size: 8.5, color: MUTED });
  };
  const rule = () => {
    room(10);
    page.drawLine({
      start: { x: MARGIN, y: y + 4 },
      end: { x: A4[0] - MARGIN, y: y + 4 },
      thickness: 0.6,
      color: MUTED,
    });
    gap(10);
  };

  // Header
  text('WeLinc Logistics', { font: bold, size: 12, color: MUTED });
  gap(4);
  text('Job order', { font: bold, size: 22 });
  text(content.number, { font: bold, size: 13 });
  text(`Sent ${manilaText(content.sentAt)}`, { color: MUTED });
  gap(6);
  rule();

  label('From');
  text(content.garageName);

  label('To');
  text(content.shop.name, { font: bold });
  text(`Contact person: ${content.shop.contactPerson ?? BLANK}`);
  text(`Phone: ${content.shop.phone ?? BLANK}`);
  text(`Address: ${content.shop.address ?? BLANK}`);

  label('Truck');
  text(
    [content.truck.plate, content.truck.model, content.truck.type]
      .filter(Boolean)
      .join(' · '),
  );
  text(
    content.truck.odometerKm == null
      ? 'Last odometer reading: not recorded'
      : `Last odometer reading: ${content.truck.odometerKm.toLocaleString('en-US')} km`,
  );
  text(`Repair ticket: ${content.repairNumber}`);

  label('Work requested');
  text(content.workRequested);

  label('Expected return');
  text(manilaText(content.expectedAt));

  label('Authorization');
  text(authorizationText(content.authorizedAmount), { font: bold });

  gap(18);
  room(90);
  text(`Sent by ${content.sentByName}`);
  gap(22);
  text('Received by (shop): name, signature, date');
  gap(14);
  text(BLANK + BLANK);

  // Footer on every page
  for (const p of doc.getPages()) {
    p.drawText(winAnsi('Bring this job order back with your receipt.'), {
      x: MARGIN,
      y: MARGIN - 20,
      size: 9,
      font: regular,
      color: MUTED,
    });
  }

  return Buffer.from(await doc.save({ useObjectStreams: false }));
}
