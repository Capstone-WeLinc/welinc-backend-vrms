// Spec 0031, AC-24a: on staging, notification email to a seed address goes to the team inbox, the
// same inbox and tag as welinc-auth's sign in codes (suite spec 0009, AC-33).
//
// DEV_EMAIL_DOMAINS, isDevAddress and seedMailRecipient are exact copies of welinc-auth's
// `src/shared/dev-email-domains.ts`. Change them together, or a seed person's notifications and
// codes land in different inboxes.

/** Made up domains the seed accounts and local tests use (suite spec 0006). */
export const DEV_EMAIL_DOMAINS = [
  'welinc.com',
  'localhost',
  'test.com',
  'example.com',
];

/** True for an address on one of the made up domains above. */
export function isDevAddress(email: string): boolean {
  const domain = email.split('@').pop()?.trim().toLowerCase() ?? '';
  return DEV_EMAIL_DOMAINS.includes(domain);
}

/** The longest tag a seed address gets in the team inbox address (spec 0009, AC-33). */
const TAG_MAX = 40;

/**
 * The team inbox address for a seed address (spec 0009, AC-33): `{tag}` in the template becomes the
 * seed address's local part, lowercased, anything outside a to z, 0 to 9, `.`, `_` and `-` turned
 * into `-`, cut to 40 characters. `vrms.admin@welinc.com` with `team+{tag}@gmail.com` gives
 * `team+vrms.admin@gmail.com`.
 */
export function seedMailRecipient(to: string, template: string): string {
  const local = to.slice(0, Math.max(to.lastIndexOf('@'), 0));
  const tag = local
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '-')
    .slice(0, TAG_MAX);
  return template.replace('{tag}', tag);
}

/**
 * Where a notification email really goes (AC-24a): a seed address goes to the template when one is
 * set; any other address, or no template, as is.
 */
export function mailRecipient(
  to: string,
  template: string | undefined,
): { to: string; redirected: boolean } {
  if (!template || !isDevAddress(to)) return { to, redirected: false };
  return { to: seedMailRecipient(to, template), redirected: true };
}
