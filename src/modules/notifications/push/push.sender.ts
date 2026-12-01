import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../../config/env';
import { SettingsService } from '../../../settings/settings.service';
import { PrismaService } from '../../../shared/prisma.service';
import type { SendOutcome } from '../../integrations/deliveries/retry-rule';
import { isNotificationType } from '../notification-catalog';
import { channelsFor } from '../preferences';
import {
  ANDROID_CHANNEL,
  chunk,
  DEVICE_NOT_REGISTERED,
  SEND_CHUNK,
  sendExpoMessages,
  type ExpoMessage,
  type ExpoTicket,
} from './expo-push';

/** Tests pass their own fetch; the app uses the global one. */
export const PUSH_FETCH = Symbol('PUSH_FETCH');

/** AC-19: nothing left to send. The worker dismisses the row with this reason. */
export const NO_PUSH_TO_SEND = 'Read in VRMS, turned off or no phone';

export type PushOutcome = { kind: 'nothing' } | SendOutcome;

/** The payload of a `NOTIFICATION_PUSH` row: ids only (`{ notificationId, recipientUserId }`). */
export function pushPayload(
  payload: Record<string, unknown>,
): { notificationId: string; recipientUserId: string } | null {
  const { notificationId, recipientUserId } = payload;
  return typeof notificationId === 'string' &&
    typeof recipientUserId === 'string'
    ? { notificationId, recipientUserId }
    : null;
}

/** AC-19: the message for one phone: the item's frozen title and message, ids as data. */
export function pushMessage(
  to: string,
  item: {
    id: string;
    title: string;
    message: string;
    repairTicketId: string | null;
  },
): ExpoMessage {
  return {
    to,
    title: item.title,
    body: item.message,
    data: {
      system: 'vrms',
      notificationId: item.id,
      ticketId: item.repairTicketId,
    },
    channelId: ANDROID_CHANNEL,
    sound: 'default',
    priority: 'high',
  };
}

/**
 * How a send ended for the outbox (AC-22): a ticket error other than DeviceNotRegistered
 * retries under the retry rule (the next attempt skips the phones already sent to); otherwise
 * the row is sent, even when every phone turned out unregistered (those are disabled).
 */
export function outcomeOf(tickets: ExpoTicket[]): SendOutcome {
  const retry = tickets.find(
    (t) => t.status === 'error' && t.error !== DEVICE_NOT_REGISTERED,
  );
  if (retry && retry.status === 'error')
    return { kind: 'no_answer', error: retry.error };
  return { kind: 'answer', status: 200, error: null };
}

/**
 * VRMS spec 0035, AC-19 and AC-22: sends one notification's push to every enabled phone of its
 * person. At send time it keeps only an unread item, of a type the person still gets by push,
 * while they are active; with nothing to send (or no phone) it answers `nothing`.
 */
@Injectable()
export class PushSender {
  private readonly fetchFn: typeof fetch;

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly config: ConfigService<Env, true>,
    @Optional() @Inject(PUSH_FETCH) fetchFn?: typeof fetch,
  ) {
    this.fetchFn = fetchFn ?? fetch;
  }

  private get accessToken(): string | undefined {
    return this.config.get('EXPO_ACCESS_TOKEN', { infer: true }) || undefined;
  }

  async send(
    deliveryId: string,
    payload: Record<string, unknown>,
  ): Promise<PushOutcome> {
    const token = this.accessToken;
    const ids = pushPayload(payload);
    if (!token || !ids) return { kind: 'nothing' };

    const item = await this.prisma.notification.findFirst({
      where: {
        id: ids.notificationId,
        recipientUserId: ids.recipientUserId,
        readAt: null,
      },
      select: {
        id: true,
        type: true,
        title: true,
        message: true,
        repairTicketId: true,
      },
    });
    if (!item || !isNotificationType(item.type)) return { kind: 'nothing' };

    const person = await this.prisma.vrmsPerson.findUnique({
      where: { authUserId: ids.recipientUserId },
      select: { isActive: true, deleted: true },
    });
    if (!person || !person.isActive || person.deleted)
      return { kind: 'nothing' };

    const choice = await this.prisma.notificationPreference.findUnique({
      where: {
        authUserId_type: { authUserId: ids.recipientUserId, type: item.type },
      },
      select: { inApp: true, email: true, push: true },
    });
    const { push } = channelsFor(item.type, choice ?? undefined, false, {
      emailAvailable: false,
      pushAvailable: true,
      settings: this.settings,
    });
    if (!push) return { kind: 'nothing' };

    // A retry skips the phones an earlier attempt already reached
    const devices = await this.prisma.pushDevice.findMany({
      where: {
        authUserId: ids.recipientUserId,
        disabledAt: null,
        sends: { none: { deliveryId, status: { in: ['SENT', 'DELIVERED'] } } },
      },
      select: { id: true, expoToken: true },
      orderBy: { createdAt: 'asc' },
    });
    if (!devices.length) return { kind: 'nothing' };

    const tickets: ExpoTicket[] = [];
    for (const part of chunk(devices, SEND_CHUNK)) {
      const answer = await sendExpoMessages(
        this.fetchFn,
        token,
        part.map((d) => pushMessage(d.expoToken, item)),
      );
      if (answer.kind !== 'tickets') {
        await this.record(
          deliveryId,
          devices.slice(0, tickets.length),
          tickets,
        );
        return answer;
      }
      tickets.push(...answer.tickets);
    }
    await this.record(deliveryId, devices, tickets);
    return outcomeOf(tickets);
  }

  /** One `push_sends` row per phone sent to; an unregistered phone is disabled at once (AC-22). */
  private async record(
    deliveryId: string,
    devices: { id: string }[],
    tickets: ExpoTicket[],
  ): Promise<void> {
    if (!tickets.length) return;
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.pushSend.createMany({
        data: tickets.map((ticket, i) => ({
          deliveryId,
          pushDeviceId: devices[i].id,
          expoTicketId: ticket.status === 'ok' ? ticket.id : null,
          status: ticket.status === 'ok' ? 'SENT' : 'REFUSED',
          error: ticket.status === 'ok' ? null : ticket.error,
        })),
      }),
      this.prisma.pushDevice.updateMany({
        where: {
          id: {
            in: devices
              .filter((_, i) => {
                const t = tickets[i];
                return (
                  t?.status === 'error' && t.error === DEVICE_NOT_REGISTERED
                );
              })
              .map((d) => d.id),
          },
        },
        data: { disabledAt: now, disabledReason: DEVICE_NOT_REGISTERED },
      }),
    ]);
  }
}
