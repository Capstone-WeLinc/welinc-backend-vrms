import {
  BadRequestException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { AuthUser } from '../../auth/account-check';
import { PermissionsService } from '../../auth/permissions/permissions.service';
import { PrismaService } from '../../shared/prisma.service';
import { SettingsService } from '../../settings/settings.service';
import type {
  PreferenceChangeDto,
  PreferencesReply,
} from './dto/preferences.dto';
import {
  isNotificationType,
  exampleText,
  NOTIFICATION_CATALOG,
  NOTIFICATION_TYPES,
  type NotificationType,
} from './notification-catalog';
import { NotificationsService } from './notifications.service';
import {
  emailDefaultOf,
  pushDefaultOf,
  receivableLock,
  type StoredChoice,
} from './preferences';
import { PushDevicesService } from './push/push-devices.service';

type Caller = Pick<AuthUser, 'sub' | 'roles'>;

/** More than every type twice is not a settings view talking. */
const MAX_CHANGES = NOTIFICATION_TYPES.length * 2;

/**
 * Spec 0031, AC-18, AC-19 and AC-21: one person's Bell and Email switches. The person is always
 * the token's user; no route takes a user id.
 */
@Injectable()
export class PreferencesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
    private readonly permissions: PermissionsService,
    private readonly devices: PushDevicesService,
  ) {}

  /**
   * Only the types the caller can receive today (AC-18). Stored choices for the others stay in
   * the table and apply again if a role change brings the type back.
   */
  async view(user: Caller): Promise<PreferencesReply> {
    const keys = this.permissions.keysFor(user.roles.map((r) => r.role));
    const rows = await this.prisma.notificationPreference.findMany({
      where: { authUserId: user.sub },
      select: { type: true, inApp: true, email: true, push: true },
    });
    const stored = new Map<string, StoredChoice>(
      rows.map((r) => [
        r.type,
        { inApp: r.inApp, email: r.email, push: r.push },
      ]),
    );
    return {
      emailAvailable: this.notifications.emailAvailable,
      pushAvailable: this.notifications.pushAvailable,
      hasPushDevice: await this.devices.hasDevice(user.sub),
      types: NOTIFICATION_TYPES.flatMap((type) => {
        const lock = receivableLock(type, keys);
        if (lock === null) return [];
        const entry = NOTIFICATION_CATALOG[type];
        const choice = stored.get(type);
        const emailDefault = emailDefaultOf(type, this.settings);
        const pushDefault = pushDefaultOf(type, this.settings);
        return {
          type,
          label: entry.label,
          example: exampleText(type),
          group: entry.group,
          // A fully locked Bell always shows on; overdue shows the verifier choice (AC-18)
          bell: lock === 'all' ? true : (choice?.inApp ?? true),
          bellLocked: lock,
          email: choice?.email ?? emailDefault,
          emailDefault,
          push: { value: choice?.push ?? pushDefault, default: pushDefault },
          customized:
            choice?.inApp != null ||
            choice?.email != null ||
            choice?.push != null,
        };
      }),
    };
  }

  /**
   * Applies every change in one transaction, or none (a bad entry refuses the whole body). A row
   * whose choices all end up null is deleted, so "Reset to defaults" leaves no rows (AC-19). Any
   * catalog type is accepted, also one the caller can't receive today, so a role change while the
   * view is open never fails a save (AC-18).
   */
  async update(
    user: Caller,
    changes: PreferenceChangeDto[],
  ): Promise<PreferencesReply> {
    if (changes.length > MAX_CHANGES) {
      throw new BadRequestException(
        `Send at most ${MAX_CHANGES} changes at once.`,
      );
    }
    const merged = new Map<NotificationType, Partial<StoredChoice>>();
    for (const change of changes) {
      if (!isNotificationType(change.type)) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          code: 'UNKNOWN_TYPE',
          message: `There is no notification type ${change.type}.`,
        });
      }
      if (
        change.bell === false &&
        NOTIFICATION_CATALOG[change.type].bellLocked === 'all'
      ) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          code: 'TYPE_LOCKED',
          message: 'This one always reaches your bell: it is your own work.',
        });
      }
      const next = { ...merged.get(change.type) };
      if (change.bell !== undefined) next.inApp = change.bell;
      if (change.email !== undefined) next.email = change.email;
      if (change.push !== undefined) next.push = change.push;
      merged.set(change.type, next);
    }

    const userId = user.sub;
    await this.prisma.$transaction(async (tx) => {
      for (const [type, change] of merged) {
        if (
          !('inApp' in change) &&
          !('email' in change) &&
          !('push' in change)
        ) {
          continue;
        }
        const row = await tx.notificationPreference.upsert({
          where: { authUserId_type: { authUserId: userId, type } },
          create: {
            authUserId: userId,
            type,
            inApp: change.inApp ?? null,
            email: change.email ?? null,
            push: change.push ?? null,
          },
          update: change,
          select: { inApp: true, email: true, push: true },
        });
        if (row.inApp === null && row.email === null && row.push === null) {
          await tx.notificationPreference.delete({
            where: { authUserId_type: { authUserId: userId, type } },
          });
        }
      }
    });
    return this.view(user);
  }
}
