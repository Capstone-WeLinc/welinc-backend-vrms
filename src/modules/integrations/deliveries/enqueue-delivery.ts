import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { KIND_ROUTES, type HttpKind } from './delivery-kinds';
import { publish, queueMessage } from '../../notifications/notify-channel';

export type EnqueueInput = {
  kind: HttpKind;
  /** The message as the other system reads it, minus `eventId` (set here) and `eventVersion` (set at send). */
  payload: Record<string, unknown>;
  repairTicketId?: string;
  referralId?: string;
  expediteRequestId?: string;
  retirementRequestId?: string;
  registerRequestId?: string;
  /** Child 0005, AC-28: a row (on another ticket) this one is sent only after. */
  waitsForId?: string;
};

/**
 * Spec 0029 (child 0004), AC-21: the only insert into the outbox. Always called with the
 * transaction of the change it reports, so the change and its message commit together or not at
 * all. Answers the new row's id, which is also the `eventId` the other system dedupes on.
 */
export async function enqueueDelivery(
  tx: Prisma.TransactionClient,
  input: EnqueueInput,
): Promise<string> {
  const id = randomUUID();
  await tx.delivery.create({
    data: {
      id,
      target: KIND_ROUTES[input.kind].target,
      kind: input.kind,
      payload: { ...input.payload, eventId: id },
      repairTicketId: input.repairTicketId,
      referralId: input.referralId,
      expediteRequestId: input.expediteRequestId,
      retirementRequestId: input.retirementRequestId,
      registerRequestId: input.registerRequestId,
      waitsForId: input.waitsForId,
    },
  });
  await publish(tx, [queueMessage('deliveries')]);
  return id;
}

/** One notification row that should also go out by email. */
export type QueuedEmail = { recipientUserId: string; notificationId: string };

/**
 * Spec 0031, AC-22: one `EMAIL` delivery per notification, in the transaction that wrote it, due
 * after the email delay. No ticket on the row, so a failed email never holds back another; the
 * worker bundles a person's due rows into one email at send time (AC-23). Ids only in the
 * payload, never an address or text (AC-25).
 */
export async function enqueueNotificationEmails(
  tx: Prisma.TransactionClient,
  emails: QueuedEmail[],
  dueAt: Date,
): Promise<void> {
  if (!emails.length) return;
  await tx.delivery.createMany({
    data: emails.map((e) => ({
      id: randomUUID(),
      target: 'EMAIL' as const,
      kind: 'NOTIFICATION_EMAIL' as const,
      payload: {
        recipientUserId: e.recipientUserId,
        notificationIds: [e.notificationId],
      },
      nextAttemptAt: dueAt,
    })),
  });
  await publish(tx, [queueMessage('deliveries')]);
}

/**
 * VRMS spec 0035, AC-19: one `PUSH` delivery per notification, in the transaction that wrote it,
 * due at once. Ids only in the payload; the worker reads the item's text at send time.
 */
export async function enqueueNotificationPushes(
  tx: Prisma.TransactionClient,
  pushes: QueuedEmail[],
): Promise<void> {
  if (!pushes.length) return;
  await tx.delivery.createMany({
    data: pushes.map((p) => ({
      id: randomUUID(),
      target: 'PUSH' as const,
      kind: 'NOTIFICATION_PUSH' as const,
      payload: {
        notificationId: p.notificationId,
        recipientUserId: p.recipientUserId,
      },
    })),
  });
}
