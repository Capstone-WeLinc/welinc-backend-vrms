import { subject } from '@casl/ability';
import type { Prisma, RepairTicket, TransferRequest } from '@prisma/client';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import type { TransferRequestView } from '../dto/transfer-requests.dto';
import { isTransferable } from './transfer-rules';

// Spec 0034: how a waiting request is read with a ticket (ticketInclude) and shown on its page.
// Apart from the service so the ticket presenter can use it without a cycle.

export const transferSelect = {
  id: true,
  status: true,
  mechanicId: true,
  requestedByUserId: true,
  requestedByName: true,
  note: true,
  createdAt: true,
  reason: { select: { id: true, name: true } },
  suggestedMechanic: { select: { id: true, name: true } },
} satisfies Prisma.TransferRequestSelect;

/** ticketInclude's piece: the one waiting request, if any (AC-3 keeps it to one). */
export const waitingTransferInclude = {
  where: { status: 'PENDING' },
  select: transferSelect,
  take: 1,
} satisfies Prisma.RepairTicket$transferRequestsArgs;

export type TransferRow = Prisma.TransferRequestGetPayload<{
  select: typeof transferSelect;
}>;

type TicketWithTransfer = RepairTicket & {
  transferRequests: TransferRow[];
  assignments: { mechanic: { authUserId: string | null } }[];
};

/** The CASL subject of a loaded request: its owner is all the rules read. */
export function transferSubject(row: Pick<TransferRow, 'requestedByUserId'>) {
  return subject('TransferRequest', row as TransferRequest);
}

/**
 * AC-4, AC-5, AC-7 and AC-10: the banner's request. Deciding needs ticket.assign and not being
 * the requester; only the requester withdraws (ability.factory.ts holds both rules).
 */
export function transferView(
  ticket: TicketWithTransfer,
  ability: AppAbility,
): TransferRequestView | null {
  const row = ticket.transferRequests[0];
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    requester: { id: row.mechanicId, name: row.requestedByName },
    requestedByUserId: row.requestedByUserId,
    reason: row.reason,
    note: row.note,
    suggestedMechanic: row.suggestedMechanic,
    createdAt: row.createdAt.toISOString(),
    // Spec 0046: deciding also needs assign on the ticket's garage
    canDecide:
      ability.can('decide', transferSubject(row)) &&
      ability.can('assign', subject('RepairTicket', ticket)),
    canWithdraw: ability.can('withdraw', transferSubject(row)),
  };
}

/** AC-1: the caller is on the ticket with ticket.work, it is transferable, and none waits. */
export function canRequestTransfer(
  ticket: TicketWithTransfer,
  ability: AppAbility,
): boolean {
  return (
    isTransferable(ticket.repairStatus) &&
    ticket.transferRequests.length === 0 &&
    ability.can('work', subject('RepairTicket', ticket))
  );
}
