import { ConflictException } from '@nestjs/common';
import { Prisma, RepairStatus } from '@prisma/client';
import { findOpenTicket, openTicketExists } from './open-ticket';
import { isFinished } from './ticket-statuses';

// Spec 0033: the Admin status override's own rules. The move itself runs through applyStatusMove
// with the `override` option.

/** AC-11: the dialog was opened on a status the ticket has since left. */
export const statusChanged = () =>
  new ConflictException({
    statusCode: 409,
    code: 'STATUS_CHANGED',
    message: 'This ticket changed status since you opened the dialog.',
  });

/** AC-11: the target is the ticket's own status. */
export const sameStatus = () =>
  new ConflictException({
    statusCode: 409,
    code: 'SAME_STATUS',
    message: 'The ticket is already in that status.',
  });

/**
 * AC-2 and AC-11: Open means no mechanic is assigned and Assigned means at least one is. Run under
 * the ticket's row lock, so the count is the one at commit. Null when the target is allowed.
 */
export function overrideMechanicProblem(
  to: RepairStatus,
  mechanics: number,
): ConflictException | null {
  if (to === RepairStatus.OPEN && mechanics > 0) {
    return new ConflictException({
      statusCode: 409,
      code: 'HAS_MECHANICS',
      message: 'Remove the mechanics first: an Open ticket has none.',
    });
  }
  if (to === RepairStatus.ASSIGNED && mechanics === 0) {
    return new ConflictException({
      statusCode: 409,
      code: 'NO_MECHANICS',
      message: 'Assign a mechanic first: an Assigned ticket has one.',
    });
  }
  return null;
}

/** AC-12: the truck left the active fleet, so its ticket can't reopen. */
export const truckInactive = () =>
  new ConflictException({
    statusCode: 409,
    code: 'TRUCK_INACTIVE',
    message:
      "This truck is no longer in the active fleet, so this ticket can't reopen.",
  });

/** AC-12: a move from Closed or Cancelled back to an open status. */
export function isReopen(from: RepairStatus, to: RepairStatus): boolean {
  return isFinished(from) && !isFinished(to);
}

/**
 * AC-12: a reopen keeps the truck to one open ticket. Locks the truck's vehicles row first (create's
 * lock and order, truck then ticket), then refuses a truck that left the fleet, then a truck with
 * another open ticket. Any other move takes no lock and passes.
 */
export async function reopenGuard(
  tx: Prisma.TransactionClient,
  ticket: { id: string; vehicleId: string; repairStatus: RepairStatus },
  to: RepairStatus,
): Promise<void> {
  if (!isReopen(ticket.repairStatus, to)) return;
  const [truck] = await tx.$queryRaw<
    { is_active: boolean; deleted: boolean }[]
  >(
    Prisma.sql`SELECT is_active, deleted_at IS NOT NULL AS deleted FROM vehicles
      WHERE id = ${ticket.vehicleId}::uuid
      FOR UPDATE`,
  );
  if (!truck || !truck.is_active || truck.deleted) throw truckInactive();
  const open = await findOpenTicket(tx, ticket.vehicleId, ticket.id);
  if (open) {
    throw openTicketExists(
      open,
      `This truck already has an open repair, ${open.repairNumber}. Close or cancel it first.`,
    );
  }
}
