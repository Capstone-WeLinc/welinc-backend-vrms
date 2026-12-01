import type { Prisma } from '@prisma/client';
import {
  SYSTEM_ACTOR,
  auditData,
  transferCancelledEvent,
  type TransferCancelCause,
} from '../audit-events';

/**
 * Spec 0034, AC-8: closes the ticket's waiting transfer request, by System, inside the caller's
 * transaction, when the ticket leaves the transferable statuses (`STATUS_CHANGED`) or the
 * requester leaves the ticket another way (`REQUESTER_REMOVED`, only when `removedMechanicIds`
 * holds the requester). The caller has already locked the ticket row. The row is stamped at `at`
 * (after the action's own rows) and doesn't move lastActivityAt: only a person's action does.
 * Returns whether a request closed.
 */
export async function closeWaitingTransfer(
  tx: Prisma.TransactionClient,
  ticketId: string,
  cause: Exclude<TransferCancelCause, 'WITHDRAWN'>,
  at: Date,
  removedMechanicIds?: readonly string[],
): Promise<boolean> {
  const waiting = await tx.transferRequest.findFirst({
    where: { repairTicketId: ticketId, status: 'PENDING' },
    select: { id: true, mechanicId: true, requestedByName: true },
  });
  if (!waiting) return false;
  if (
    cause === 'REQUESTER_REMOVED' &&
    !removedMechanicIds?.includes(waiting.mechanicId)
  ) {
    return false;
  }
  const { count } = await tx.transferRequest.updateMany({
    where: { id: waiting.id, status: 'PENDING' },
    data: { status: 'CANCELLED', cancelCause: cause, decidedAt: at },
  });
  if (count === 0) return false;
  await tx.auditLog.create({
    data: {
      repairTicketId: ticketId,
      ...auditData(
        SYSTEM_ACTOR,
        transferCancelledEvent(waiting.requestedByName, cause),
        at,
      ),
    },
  });
  return true;
}
