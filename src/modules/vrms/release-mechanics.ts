import type { Prisma } from '@prisma/client';
import type { NotifyEvent } from '../notifications/notifications.service';
import {
  auditData,
  mechanicsChangedEvent,
  type RowActor,
  stampedAt,
} from './audit-events';
import { closeWaitingTransfer } from './transfers/close-waiting-transfer';

/**
 * Spec 0038 (0002 AC-18): takes every mechanic off a ticket inside the caller's transaction, which
 * already holds the ticket row lock, the way the mechanics edit removes them (ticket-edits.service):
 * one MECHANIC_UNASSIGNED row naming them, and a waiting transfer request closes as
 * REQUESTER_REMOVED. It never moves the status (no M2): the caller's own move follows. Answers how
 * many rows it stamped (from `at`) and the `ticket.unassigned` event for the caller's notify().
 */
export async function releaseMechanics(
  tx: Prisma.TransactionClient,
  ticketId: string,
  actor: RowActor,
  at: Date,
  note: string | null = null,
): Promise<{ rows: number; event: NotifyEvent | null }> {
  const assignments = await tx.ticketAssignment.findMany({
    where: { repairTicketId: ticketId },
    orderBy: { assignedAt: 'asc' },
    select: { mechanic: { select: { id: true, name: true } } },
  });
  if (assignments.length === 0) return { rows: 0, event: null };
  const mechanics = assignments.map((a) => a.mechanic);
  const ids = mechanics.map((m) => m.id);

  await tx.ticketAssignment.deleteMany({ where: { repairTicketId: ticketId } });
  await tx.auditLog.create({
    data: {
      repairTicketId: ticketId,
      ...auditData(
        actor,
        mechanicsChangedEvent(
          'removed',
          mechanics.map((m) => m.name),
          null,
          note,
        ),
        at,
      ),
    },
  });
  const closed = await closeWaitingTransfer(
    tx,
    ticketId,
    'REQUESTER_REMOVED',
    stampedAt(at, 1),
    ids,
  );
  return {
    rows: closed ? 2 : 1,
    event: { type: 'ticket.unassigned', ticketId, mechanicIds: ids },
  };
}
