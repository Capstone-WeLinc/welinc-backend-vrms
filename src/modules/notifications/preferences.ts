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
