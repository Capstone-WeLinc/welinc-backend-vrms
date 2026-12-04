// Spec 0031, AC-23 and AC-24: what one notification email says. Pure, so the wording and the
// escaping are tested without a mail server.
//
// No email holds a link (AC-24, amended 2026-11-30): Brevo rewrites every link through its click
// tracking domain, which some Philippine networks can't reach, and our plan can't turn that off.
// So the emails name the host and the ticket in plain words, the same trade welinc-auth made
// (suite spec 0009 AC-34). The spec file checks both parts for `<a` and `://`.

/** The fields of one notification an email shows. */
export type EmailItem = {
  title: string;
  message: string;
  targetType: string | null;
  targetId: string | null;
  /** The notification's frozen snapshot: `repairNumber`, or a report's name and tiles. */
  data: unknown;
};

export type BuiltEmail = { subject: string; text: string; html: string };

/** AC-23: one email lists at most this many items, then "and N more". */
export const EMAIL_LIST_MAX = 20;

/** The settings footer, in plain words (AC-24). */
export const EMAIL_FOOTER =
  'To choose which emails you get, open the bell in VRMS and click the gear.';

/** Escapes every inserted value (Security model: emails escape every inserted value). */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** The host people type to open VRMS, from `WEB_APP_URL` ("staging-vrms.welinc.app"). */
export function webAppHost(webAppUrl: string): string {
  return new URL(webAppUrl).host;
}

function dataText(data: unknown, key: string): string | null {
  if (!data || typeof data !== 'object') return null;
  const value = (data as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

const repairNumber = (data: unknown) => dataText(data, 'repairNumber');

/** Spec 0041: a report email's summary counts, or none for every other item. */
function tiles(data: unknown): { label: string; value: string }[] {
  const raw = dataText(data, 'tiles');
  return raw ? (JSON.parse(raw) as { label: string; value: string }[]) : [];
}

/**
 * Where to find an item once VRMS is open, in plain words, from its target type (Value sourcing):
 * a ticket (expedites included) by its number, a referral by its list, anything else nothing.
 */
export function whereToFind(
  item: Pick<EmailItem, 'targetType' | 'targetId' | 'data'>,
): string | null {
  if (!item.targetId) return null;
  switch (item.targetType) {
    case 'REPAIR_TICKET': {
      const number = repairNumber(item.data);
      return number ? `find ${number}` : null;
    }
    case 'REFERRAL':
      return 'go to Repair tickets, then Referrals';
    // Spec 0041, said in words like every other item (AC-24 of spec 0031: no links)
    case 'REPORT': {
      const name = dataText(item.data, 'reportName');
      return name ? `go to Reports, then ${name}` : 'go to Reports';
    }
    case 'REPORT_SUBSCRIPTIONS':
      return 'go to Reports, then Sent to you';
    default:
      return null;
  }
}

/** "Open VRMS at staging-vrms.welinc.app and find REP-20261116-XKIU." */
export function placeLine(item: EmailItem, host: string): string {
  const where = whereToFind(item);
  return where ? `Open VRMS at ${host} and ${where}.` : `Open VRMS at ${host}.`;
}

/** Keeps a header line on one line, whatever the text held. */
function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/**
 * One item reads as a normal email; several become a list ("4 updates in VRMS"), newest first as
 * given, up to 20 and then "and N more", each with where to find it (AC-23). Every subject starts
 * `[VRMS]` (AC-24). `items` must not be empty.
 */
export function buildNotificationEmail(
  items: EmailItem[],
  webAppUrl: string,
): BuiltEmail {
  const host = webAppHost(webAppUrl);

  if (items.length === 1) {
    const [item] = items;
    const place = placeLine(item, host);
    const subject = `[VRMS] ${oneLine(item.title)}`;
    const counts = tiles(item.data);
    const filters = dataText(item.data, 'filters');
    const text = [
      item.title,
      '',
      item.message,
      '',
      ...(counts.length
        ? [...counts.map((c) => `${c.label}: ${c.value}`), '']
        : []),
      ...(filters ? [filters, ''] : []),
      place,
      '',
      EMAIL_FOOTER,
    ].join('\n');
    const html = layout(
      `<h1 style="font-size:18px;margin:0 0 8px">${escapeHtml(item.title)}</h1>
<p style="margin:0 0 16px">${escapeHtml(item.message)}</p>
${countsTable(counts)}${filters ? `<p style="margin:0 0 16px;color:#5b6475">${escapeHtml(filters)}</p>` : ''}<p style="margin:0;font-weight:600">${escapeHtml(place)}</p>`,
    );
    return { subject, text, html };
  }

  const shown = items.slice(0, EMAIL_LIST_MAX);
  const more = items.length - shown.length;
  const heading = `${items.length} updates in VRMS`;
  const subject = `[VRMS] ${heading}`;
  const open = `Open VRMS at ${host} to see them.`;
  const where = (item: EmailItem) => {
    const line = whereToFind(item);
    return line ? `${capitalize(line)}.` : null;
  };
  const text = [
    heading,
    '',
    ...shown.flatMap((item) => [
      item.title,
      item.message,
      ...(where(item) ? [where(item)!] : []),
      '',
    ]),
    ...(more > 0 ? [`and ${more} more`, ''] : []),
    open,
    '',
    EMAIL_FOOTER,
  ].join('\n');
  const list = shown
    .map((item) => {
      const line = where(item);
      return `<li style="margin:0 0 16px">
<div style="font-weight:600;color:#0b2545">${escapeHtml(item.title)}</div>
<div>${escapeHtml(item.message)}</div>
${line ? `<div style="color:#5b6475">${escapeHtml(line)}</div>` : ''}
</li>`;
    })
    .join('\n');
  const html = layout(
    `<h1 style="font-size:18px;margin:0 0 16px">${escapeHtml(heading)}</h1>
<ul style="padding-left:20px;margin:0 0 16px">
${list}
</ul>
${more > 0 ? `<p style="margin:0 0 16px">and ${more} more</p>` : ''}
<p style="margin:0;font-weight:600">${escapeHtml(open)}</p>`,
  );
  return { subject, text, html };
}

function countsTable(counts: { label: string; value: string }[]): string {
  if (!counts.length) return '';
  const rows = counts
    .map(
      (c) =>
        `<tr><td style="padding:4px 24px 4px 0">${escapeHtml(c.label)}</td><td style="padding:4px 0;font-weight:600;text-align:right">${escapeHtml(c.value)}</td></tr>`,
    )
    .join('');
  return `<table style="border-collapse:collapse;margin:0 0 16px">${rows}</table>\n`;
}

function layout(body: string): string {
  return `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f5f6f8;font-family:Arial,Helvetica,sans-serif;color:#1a1f2b;font-size:14px;line-height:1.5">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:8px;padding:24px">
${body}
<hr style="border:none;border-top:1px solid #e2e5ea;margin:24px 0 12px">
<p style="margin:0;font-size:12px;color:#5b6475">${escapeHtml(EMAIL_FOOTER)}</p>
</div>
</body></html>`;
}
