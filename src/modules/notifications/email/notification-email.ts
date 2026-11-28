// Spec 0031, AC-23 and AC-24: what one notification email says. Pure, so the wording, the links
// and the escaping are tested without a mail server.

/** The fields of one notification an email shows. */
export type EmailItem = {
  title: string;
  message: string;
  targetType: string | null;
  targetId: string | null;
};

export type BuiltEmail = { subject: string; text: string; html: string };

/** AC-23: one email lists at most this many items, then "and N more". */
export const EMAIL_LIST_MAX = 20;

/** Escapes every inserted value (Security model: emails escape every inserted value). */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * The web app path of an item, from the same allow list the bell uses (web-vrms
 * `notificationDisplay.ts`). An unknown type links to the app's home.
 */
export function emailTargetPath(
  item: Pick<EmailItem, 'targetType' | 'targetId'>,
): string {
  if (!item.targetId) return '/';
  const id = encodeURIComponent(item.targetId);
  switch (item.targetType) {
    case 'REPAIR_TICKET':
      return `/repairs/${id}`;
    case 'REFERRAL':
      return `/repairs?view=referrals&referral=${id}`;
    default:
      return '/';
  }
}

/** The bell's settings view, where people choose which emails they get (AC-24). */
export function settingsLink(webAppUrl: string): string {
  return `${trimSlash(webAppUrl)}/?notifications=settings`;
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

const FOOTER = 'Choose which emails you get';

/** Keeps a header line on one line, whatever the text held. */
function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

/**
 * One item reads as a normal email with a button; several become a list ("4 updates in VRMS"),
 * newest first as given, up to 20 and then "and N more" (AC-23). Every subject starts `[VRMS]`
 * (AC-24). `items` must not be empty.
 */
export function buildNotificationEmail(
  items: EmailItem[],
  webAppUrl: string,
): BuiltEmail {
  const base = trimSlash(webAppUrl);
  const link = (item: EmailItem) => `${base}${emailTargetPath(item)}`;
  const settings = settingsLink(webAppUrl);

  if (items.length === 1) {
    const [item] = items;
    const subject = `[VRMS] ${oneLine(item.title)}`;
    const text = [
      item.title,
      '',
      item.message,
      '',
      `Open in VRMS: ${link(item)}`,
      '',
      `${FOOTER}: ${settings}`,
    ].join('\n');
    const html = layout(
      `<h1 style="font-size:18px;margin:0 0 8px">${escapeHtml(item.title)}</h1>
<p style="margin:0 0 20px">${escapeHtml(item.message)}</p>
${button(link(item), 'Open in VRMS')}`,
      settings,
    );
    return { subject, text, html };
  }

  const shown = items.slice(0, EMAIL_LIST_MAX);
  const more = items.length - shown.length;
  const heading = `${items.length} updates in VRMS`;
  const subject = `[VRMS] ${heading}`;
  const text = [
    heading,
    '',
    ...shown.flatMap((item) => [item.title, item.message, link(item), '']),
    ...(more > 0 ? [`and ${more} more`, ''] : []),
    `${FOOTER}: ${settings}`,
  ].join('\n');
  const list = shown
    .map(
      (item) => `<li style="margin:0 0 16px">
<a href="${escapeHtml(link(item))}" style="font-weight:600;color:#0b2545">${escapeHtml(item.title)}</a>
<div>${escapeHtml(item.message)}</div>
</li>`,
    )
    .join('\n');
  const html = layout(
    `<h1 style="font-size:18px;margin:0 0 16px">${escapeHtml(heading)}</h1>
<ul style="padding-left:20px;margin:0 0 16px">
${list}
</ul>
${more > 0 ? `<p style="margin:0 0 20px">and ${more} more</p>` : ''}
${button(base, 'Open VRMS')}`,
    settings,
  );
  return { subject, text, html };
}

function button(href: string, label: string): string {
  return `<a href="${escapeHtml(href)}" style="display:inline-block;padding:10px 18px;background:#0b2545;color:#ffffff;text-decoration:none;border-radius:6px">${escapeHtml(label)}</a>`;
}

function layout(body: string, settings: string): string {
  return `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f5f6f8;font-family:Arial,Helvetica,sans-serif;color:#1a1f2b;font-size:14px;line-height:1.5">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:8px;padding:24px">
${body}
<hr style="border:none;border-top:1px solid #e2e5ea;margin:24px 0 12px">
<p style="margin:0;font-size:12px;color:#5b6475"><a href="${escapeHtml(settings)}" style="color:#5b6475">${FOOTER}</a></p>
</div>
</body></html>`;
}
