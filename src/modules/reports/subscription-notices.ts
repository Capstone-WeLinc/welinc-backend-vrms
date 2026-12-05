import type { Prisma } from '@prisma/client';
import type { NotificationsService } from '../notifications/notifications.service';

// Spec 0041, AC-38: the one "paused" notice, for lost access and for a saved report that is
// deleted or no longer shared.

export function pausedNotice(
  notifications: NotificationsService,
  tx: Prisma.TransactionClient,
  subscription: { id: string; userId: string },
  reportName: string,
  reason: string,
) {
  return notifications.notify(tx, { userId: null, name: 'VRMS' }, [
    {
      type: 'report.subscription_paused',
      data: {
        recipientUserId: subscription.userId,
        subscriptionId: subscription.id,
        reportName,
        reason,
      },
    },
  ]);
}

/**
 * Removes other people's subscriptions to a saved report that is being deleted or unshared,
 * and tells each of them once. `keep` are the people whose subscriptions stay or who need no
 * notice (the one acting; on unsharing, the owner too).
 */
export async function dropSubscriptions(
  notifications: NotificationsService,
  tx: Prisma.TransactionClient,
  saved: { id: string; name: string },
  keep: string[],
  reason: string,
) {
  const rows = await tx.reportSubscription.findMany({
    where: { savedReportId: saved.id, userId: { notIn: keep } },
    select: { id: true, userId: true },
  });
  if (rows.length === 0) return;
  await tx.reportSubscription.deleteMany({
    where: { id: { in: rows.map((r) => r.id) } },
  });
  const told = new Set<string>();
  for (const row of rows) {
    if (told.has(row.userId)) continue;
    told.add(row.userId);
    await pausedNotice(notifications, tx, row, saved.name, reason);
  }
}
