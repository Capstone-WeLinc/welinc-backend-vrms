import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

// Spec 0029 (child 0005), AC-32: the pure parts of the register request, and the sync's hook.

/** One spelling per plate: trimmed, single spaced, upper case. */
export function normalizePlate(plate: string): string {
  return plate.trim().replace(/\s+/g, ' ').toUpperCase();
}

export const registerRequestPending = () =>
  new ConflictException({
    statusCode: 409,
    code: 'REGISTER_REQUEST_PENDING',
    message: 'A request for this plate is already waiting on VMMMS.',
  });

export const vehicleExists = () =>
  new ConflictException({
    statusCode: 409,
    code: 'VEHICLE_EXISTS',
    message: 'A truck with this plate is already in the fleet.',
  });

/** The message VMMS gets (eventId is added by the outbox). */
export function registerRequestPayload(input: {
  requestId: string;
  plateNumber: string;
  model: string;
  vmmsGarageId: string | null;
  note: string | null;
  requestedByName: string;
  occurredAt: Date;
}): Record<string, unknown> {
  return {
    requestId: input.requestId,
    plateNumber: input.plateNumber,
    model: input.model,
    ...(input.vmmsGarageId && { vmmsGarageId: input.vmmsGarageId }),
    ...(input.note && { note: input.note }),
    requestedByName: input.requestedByName,
    occurredAt: input.occurredAt.toISOString(),
  };
}

/**
 * Called by the fleet sync when a VMMS truck is applied: a waiting request for its plate turns
 * Ready and points at the truck, so the new ticket form can pick it.
 */
export async function readyRegisterRequests(
  tx: Prisma.TransactionClient,
  vehicleId: string,
  plateNumber: string,
  now: Date,
): Promise<number> {
  const { count } = await tx.registerRequest.updateMany({
    where: {
      status: 'WAITING',
      plateNumber: { equals: normalizePlate(plateNumber), mode: 'insensitive' },
    },
    data: { status: 'READY', vehicleId, readyAt: now },
  });
  return count;
}
