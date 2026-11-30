import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { OPEN_STATUSES } from './ticket-statuses';

// A truck has at most one open ticket (spec 0016, AC-3). Create and the override's reopen
// (spec 0033, AC-12) both decide it under the truck's vehicles row lock, truck first.

export interface OpenTicketRef {
  id: string;
  repairNumber: string;
}

/** The 409 both routes send, with the other ticket so the web can link to it. */
export const openTicketExists = (ticket: OpenTicketRef, message: string) =>
  new ConflictException({
    statusCode: 409,
    code: 'OPEN_TICKET_EXISTS',
    message,
    ticket,
  });

/** The truck's open ticket, other than `exceptId`; newest first, as create reads it. */
export function findOpenTicket(
  db: Pick<Prisma.TransactionClient, 'repairTicket'>,
  vehicleId: string,
  exceptId?: string,
): Promise<OpenTicketRef | null> {
  return db.repairTicket.findFirst({
    where: {
      vehicleId,
      repairStatus: { in: OPEN_STATUSES },
      ...(exceptId && { id: { not: exceptId } }),
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, repairNumber: true },
  });
}
