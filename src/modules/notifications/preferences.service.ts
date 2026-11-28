import {
  BadRequestException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import { PrismaService } from '../../shared/prisma.service';
import { SettingsService } from '../../settings/settings.service';
import type {
  PreferenceChangeDto,
  PreferencesReply,
} from './dto/preferences.dto';
import {
  isNotificationType,
  NOTIFICATION_CATALOG,
  NOTIFICATION_TYPES,
  type NotificationType,
} from './notification-catalog';
import { NotificationsService } from './notifications.service';
import { emailDefaultOf, type StoredChoice } from './preferences';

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
  ) {}

  async view(userId: string): Promise<PreferencesReply> {
    const rows = await this.prisma.notificationPreference.findMany({
      where: { authUserId: userId },
      select: { type: true, inApp: true, email: true },
    });
    const stored = new Map<string, StoredChoice>(
      rows.map((r) => [r.type, { inApp: r.inApp, email: r.email }]),
    );
    return {
      emailAvailable: this.notifications.emailAvailable,
      types: NOTIFICATION_TYPES.map((type) => {
        const entry = NOTIFICATION_CATALOG[type];
        const choice = stored.get(type);
        const emailDefault = emailDefaultOf(type, this.settings);
        return {
          type,
          label: entry.label,
          group: entry.group,
          // A fully locked Bell always shows on; overdue shows the verifier choice (AC-18)
          bell: entry.bellLocked === 'all' ? true : (choice?.inApp ?? true),
          bellLocked: entry.bellLocked,
          email: choice?.email ?? emailDefault,
          emailDefault,
          customized: choice?.inApp != null || choice?.email != null,
        };
      }),
    };
  }

  /**
   * Applies every change in one transaction, or none (a bad entry refuses the whole body). A row
   * whose two choices end up null is deleted, so "Reset to defaults" leaves no rows (AC-19).
   */
  async update(
    userId: string,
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
      merged.set(change.type, next);
    }

    await this.prisma.$transaction(async (tx) => {
      for (const [type, change] of merged) {
        if (!('inApp' in change) && !('email' in change)) continue;
        const row = await tx.notificationPreference.upsert({
          where: { authUserId_type: { authUserId: userId, type } },
          create: {
            authUserId: userId,
            type,
            inApp: change.inApp ?? null,
            email: change.email ?? null,
          },
          update: change,
          select: { inApp: true, email: true },
        });
        if (row.inApp === null && row.email === null) {
          await tx.notificationPreference.delete({
            where: { authUserId_type: { authUserId: userId, type } },
          });
        }
      }
    });
    return this.view(userId);
  }
}
