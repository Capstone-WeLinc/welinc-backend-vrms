import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  auditData,
  isSystemActor,
  retirementRequestedEvent,
  whoName,
  type RowActor,
} from '../vrms/audit-events';
import { queueNotification } from '../notifications/notify-queue';
import { enqueueDelivery } from './deliveries/enqueue-delivery';

// Spec 0029 (child 0005), AC-28: a ticket closed as beyond repair asks VMMS to retire the truck.

/** Spec 0029 (child 0005), AC-28: while VMMS decides, the truck takes no new ticket and the ticket no reopen. */
export const retirementPending = () =>
  new ConflictException({
    statusCode: 409,
    code: 'RETIREMENT_PENDING',
    message:
      'VMMMS is deciding whether to retire this truck. It takes no new ticket until VMMMS answers.',
  });

/** Refuses with 409 RETIREMENT_PENDING while a request for the truck (or ticket) waits. */
export async function assertNoRetirementWaiting(
  tx: Prisma.TransactionClient,
  where: { vehicleId: string } | { repairTicketId: string },
): Promise<void> {
  const waiting = await tx.retirementRequest.findFirst({
    where: { ...where, status: 'WAITING' },
    select: { id: true },
  });
  if (waiting) throw retirementPending();
}

/** The message VMMS gets (eventId is added by the outbox). */
export function retirementRequestPayload(input: {
  requestId: string;
  vmmsVehicleId: string;
  repairTicketId: string;
  repairTicketNumber: string;
  reason: string;
  estimatedRepairCost?: number | null;
  occurredAt: Date;
}): Record<string, unknown> {
  return {
    requestId: input.requestId,
    vmmsVehicleId: input.vmmsVehicleId,
    repairTicketId: input.repairTicketId,
    repairTicketNumber: input.repairTicketNumber,
    reason: input.reason,
    // Optional, pesos; left out when the closer gave none
    ...(input.estimatedRepairCost != null && {
      estimatedRepairCost: input.estimatedRepairCost,
    }),
    occurredAt: input.occurredAt.toISOString(),
  };
}

/**
 * In the close's transaction, with the ticket row locked: stores the request, writes its audit
 * row and queues `RETIREMENT_REQUEST` in the ticket's line, after its earlier events. The ticket
 * sends no `COMPLETED` now (VMMS keeps the truck Under Repair until it decides).
 */
export async function requestRetirement(
  tx: Prisma.TransactionClient,
  ticketId: string,
  ask: { reason: string; estimatedRepairCost?: number | null },
  actor: RowActor,
  at: Date,
): Promise<string> {
  const ticket = await tx.repairTicket.findUniqueOrThrow({
    where: { id: ticketId },
    select: {
      repairNumber: true,
      vehicleId: true,
      vehicle: { select: { vmmsVehicleId: true } },
    },
  });
  const vmmsVehicleId = ticket.vehicle.vmmsVehicleId;
  // The caller refuses a truck VMMS doesn't know before the move; this is the backstop
  if (!vmmsVehicleId)
    throw new Error('A retirement request needs a VMMMS truck');
  const requestId = randomUUID();
  const person = isSystemActor(actor) ? null : actor;
  await tx.retirementRequest.create({
    data: {
      id: requestId,
      repairTicketId: ticketId,
      vehicleId: ticket.vehicleId,
      reason: ask.reason,
      estimatedRepairCost: ask.estimatedRepairCost ?? null,
      requestedByUserId: person?.sub ?? null,
      requestedByName: person ? whoName(person) : null,
      createdAt: at,
    },
  });
  await tx.auditLog.create({
    data: {
      repairTicketId: ticketId,
      ...auditData(actor, retirementRequestedEvent(ask.reason), at),
    },
  });
  await enqueueDelivery(tx, {
    kind: 'RETIREMENT_REQUEST',
    repairTicketId: ticketId,
    retirementRequestId: requestId,
    payload: retirementRequestPayload({
      requestId,
      vmmsVehicleId,
      repairTicketId: ticketId,
      repairTicketNumber: ticket.repairNumber,
      reason: ask.reason,
      estimatedRepairCost: ask.estimatedRepairCost,
      occurredAt: at,
    }),
  });
  // The Admins hear of it; the caller's notify() sends it in this transaction
  queueNotification(tx, {
    type: 'retirement.requested',
    ticketId,
    data: {
      reason: ask.reason,
      estimatedRepairCost: ask.estimatedRepairCost ?? null,
    },
  });
  return requestId;
}
