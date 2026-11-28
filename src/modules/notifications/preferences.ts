import type { PermissionKey } from '../../auth/permissions/catalog';
import type { SettingsService } from '../../settings/settings.service';
import {
  emailSettingKey,
  NOTIFICATION_CATALOG,
  type NotificationType,
} from './notification-catalog';

// Spec 0031, AC-18 to AC-20 and AC-26: the one rule for which channels a notification takes.
// notify() and the preferences routes both read it, so the bell's switches always say what
// really happens.

/** A stored choice: null (or no row) follows the default. */
export type StoredChoice = { inApp: boolean | null; email: boolean | null };

/** Email is on for the server only when the notification sender has a host (AC-26). */
export type EmailContext = {
  emailAvailable: boolean;
  settings: Pick<SettingsService, 'get'>;
};

/** The type's email default from Settings (AC-20), whatever the server's sender. */
export function emailDefaultOf(
  type: NotificationType,
  settings: Pick<SettingsService, 'get'>,
): boolean {
  return settings.get(emailSettingKey(type));
}

/** A Bell lock as one person sees it. */
export type BellLock = 'all' | 'assigned' | 'none';

/**
 * AC-18 (amended 2026-11-28): whether the settings view lists a type for someone holding `keys`,
 * and the Bell lock they see; null when they can't receive it. A ticket's mechanics are always
 * people with `ticket.assignable` (the roster key), and a permission rule needs its own key.
 * `ticket.overdue` is locked fully for someone who gets it only as a mechanic, free for a
 * verifier only, and partly locked for someone who is both.
 */
export function receivableLock(
  type: NotificationType,
  keys: ReadonlySet<PermissionKey>,
): BellLock | null {
  const entry = NOTIFICATION_CATALOG[type];
  const asMechanic =
    keys.has('ticket.assignable') &&
    entry.recipients.some((r) => r.kind !== 'permission');
  const asHolder = entry.recipients.some(
    (r) => r.kind === 'permission' && keys.has(r.key),
  );
  if (!asMechanic && !asHolder) return null;
  if (entry.bellLocked !== 'assigned') return entry.bellLocked;
  if (!asMechanic) return 'none';
  return asHolder ? 'assigned' : 'all';
}

/**
 * The channels one item takes for one recipient. The Bell is locked for every recipient of
 * `ticket.assigned` and `ticket.sent_back`, and for the assigned mechanics of `ticket.overdue`
 * (AC-18); otherwise a stored choice wins over the default (AC-19). Email also needs the sender.
 */
export function channelsFor(
  type: NotificationType,
  stored: StoredChoice | undefined,
  viaAssigned: boolean,
  ctx: EmailContext,
): { inApp: boolean; email: boolean } {
  const lock = NOTIFICATION_CATALOG[type].bellLocked;
  const locked = lock === 'all' || (lock === 'assigned' && viaAssigned);
  const inApp = locked ? true : (stored?.inApp ?? true);
  const email =
    ctx.emailAvailable && (stored?.email ?? emailDefaultOf(type, ctx.settings));
  return { inApp, email };
}
