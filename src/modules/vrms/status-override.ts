import { ConflictException } from '@nestjs/common';
import { RepairStatus } from '@prisma/client';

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
