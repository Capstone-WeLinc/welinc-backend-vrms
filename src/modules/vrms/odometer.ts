import {
  BadRequestException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma, RepairStatus } from '@prisma/client';

// Spec 0016, AC-7: the odometer floor and jump rules for a new ticket.

type Reader = Pick<Prisma.TransactionClient, 'repairTicket' | 'vehicle'>;

function resolveOdometerFloor(
  maxTicketOdometer: number | null,
  vehicleOdometer: number,
): number {
  return maxTicketOdometer !== null ? maxTicketOdometer : vehicleOdometer;
}

/**
 * The lowest reading a new ticket may carry: the highest odometer on the truck's non cancelled
 * tickets whenever it has any, and the vehicle's own reading only when it has none. The create
 * check and the vehicle summary both read it here.
 */
export async function vehicleOdometerFloor(
  db: Reader,
  vehicleId: string,
): Promise<number> {
  const top = await db.repairTicket.aggregate({
    _max: { odometer: true },
    where: { vehicleId, repairStatus: { not: RepairStatus.CANCELLED } },
  });
  if (top._max.odometer !== null) return top._max.odometer;
  const vehicle = await db.vehicle.findUniqueOrThrow({
    where: { id: vehicleId },
    select: { odometer: true },
  });
  return resolveOdometerFloor(top._max.odometer, vehicle.odometer);
}

/**
 * Batched form of `vehicleOdometerFloor` for many trucks at once (spec 0048): highest odometer on
 * each truck's non-cancelled tickets, falling back to `vehicle.odometer` when it has none, or null
 * when no vehicle row exists for that id.
 */
export async function vehicleOdometerFloors(
  db: Reader,
  vehicleIds: readonly string[],
): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  if (vehicleIds.length === 0) return out;
  const uniqueIds = [...new Set(vehicleIds)];
  const [ticketMaxRows, vehicles] = await Promise.all([
    db.repairTicket.groupBy({
      by: ['vehicleId'],
      where: {
        vehicleId: { in: uniqueIds },
        repairStatus: { not: RepairStatus.CANCELLED },
      },
      _max: { odometer: true },
    }),
    db.vehicle.findMany({
      where: { id: { in: uniqueIds } },
      select: { id: true, odometer: true },
    }),
  ]);
  const maxByVehicle = new Map<string, number | null>(
    ticketMaxRows.map((row) => [row.vehicleId, row._max.odometer]),
  );
  const vehicleOdoById = new Map<string, number>(
    vehicles.map((v) => [v.id, v.odometer]),
  );
  for (const id of uniqueIds) {
    const ticketMax = maxByVehicle.get(id) ?? null;
    const vehicleOdo = vehicleOdoById.get(id);
    if (ticketMax !== null) {
      out.set(id, ticketMax);
    } else if (vehicleOdo !== undefined) {
      out.set(id, resolveOdometerFloor(null, vehicleOdo));
    } else {
      out.set(id, null);
    }
  }
  return out;
}

/** Spec 0019, AC-5: the readings a corrected ticket must sit between. */
export type OdometerBounds = {
  /**
   * The highest reading ordered before this ticket; null when there is none, so the oldest ticket
   * on a truck has no floor (the vehicle's own reading is the truck's latest, never a floor here).
   */
  floor: number | null;
  /** The ticket that holds the floor; null when there is no floor. */
  floorTicket: string | null;
  /** The lowest reading ordered after this ticket; null when there is none. */
  ceiling: number | null;
  ceilingTicket: string | null;
};

/**
 * Spec 0019, AC-5: "other tickets" are the truck's non cancelled tickets except this one, ordered
 * by (createdAt, id) so tickets created at the same moment still have an order. Never
 * vehicleOdometerFloor, which counts this ticket too. A closed floor ticket counts like an open one.
 */
export async function ticketOdometerBounds(
  db: Reader,
  ticket: { id: string; vehicleId: string; createdAt: Date },
): Promise<OdometerBounds> {
  const others: Prisma.RepairTicketWhereInput = {
    vehicleId: ticket.vehicleId,
    id: { not: ticket.id },
    repairStatus: { not: RepairStatus.CANCELLED },
  };
  const [before, after] = await Promise.all([
    db.repairTicket.findFirst({
      where: {
        ...others,
        OR: [
          { createdAt: { lt: ticket.createdAt } },
          { createdAt: ticket.createdAt, id: { lt: ticket.id } },
        ],
      },
      orderBy: [{ odometer: 'desc' }, { createdAt: 'desc' }],
      select: { odometer: true, repairNumber: true },
    }),
    db.repairTicket.findFirst({
      where: {
        ...others,
        OR: [
          { createdAt: { gt: ticket.createdAt } },
          { createdAt: ticket.createdAt, id: { gt: ticket.id } },
        ],
      },
      orderBy: [{ odometer: 'asc' }, { createdAt: 'asc' }],
      select: { odometer: true, repairNumber: true },
    }),
  ]);
  return {
    floor: before?.odometer ?? null,
    floorTicket: before?.repairNumber ?? null,
    ceiling: after?.odometer ?? null,
    ceilingTicket: after?.repairNumber ?? null,
  };
}

/**
 * Spec 0019, AC-5: the 400 for a corrected reading below the floor, above the ceiling, or a big
 * jump over the floor nobody confirmed; null when it is fine. Both messages name the blocking
 * ticket.
 */
export function correctedOdometerProblem(
  reading: number,
  bounds: OdometerBounds,
  jumpWarnKm: number,
  confirmed: boolean,
): BadRequestException | null {
  const km = (n: number) => `${n.toLocaleString('en-US')} km`;
  if (bounds.floor !== null && reading < bounds.floor) {
    return new BadRequestException({
      statusCode: 400,
      code: 'ODOMETER_BELOW_LAST',
      message: `Odometer can't be lower than ${km(bounds.floor)}, the reading on ${bounds.floorTicket}.`,
      last: bounds.floor,
      repairNumber: bounds.floorTicket,
    });
  }
  if (bounds.ceiling !== null && reading > bounds.ceiling) {
    return new BadRequestException({
      statusCode: 400,
      code: 'ODOMETER_ABOVE_NEXT',
      message: `Odometer can't be higher than ${km(bounds.ceiling)}, the reading on the later ticket ${bounds.ceilingTicket}.`,
      next: bounds.ceiling,
      repairNumber: bounds.ceilingTicket,
    });
  }
  // The jump rule, against the floor, as on create; no floor means nothing to jump from
  if (bounds.floor === null) return null;
  return odometerProblem(reading, bounds.floor, jumpWarnKm, confirmed);
}

/** The 400 for a reading below the floor or a big jump nobody confirmed; null when it is fine. */
export function odometerProblem(
  reading: number,
  floor: number,
  jumpWarnKm: number,
  confirmed: boolean,
): BadRequestException | null {
  if (reading < floor) {
    return new BadRequestException({
      statusCode: 400,
      code: 'ODOMETER_BELOW_LAST',
      message: `Odometer can't be lower than the last reading, ${floor.toLocaleString('en-US')} km.`,
      last: floor,
    });
  }
  // No baseline yet (floor 0): nothing to jump from
  if (floor > 0 && reading - floor > jumpWarnKm && !confirmed) {
    return new BadRequestException({
      statusCode: 400,
      code: 'ODOMETER_JUMP_UNCONFIRMED',
      message: `This reading is ${(reading - floor).toLocaleString('en-US')} km above the last one, ${floor.toLocaleString('en-US')} km. Confirm it is right.`,
      last: floor,
    });
  }
  return null;
}

/**
 * Spec 0029 (child 0005), AC-31: VMMS owns the odometer, so a new ticket may not read below the
 * truck's VMMS reading (fresh, or the copy when VMMS can't be reached). Null when it is fine.
 */
export function belowVmmsProblem(
  reading: number,
  vmmsOdometer: number,
): UnprocessableEntityException | null {
  if (reading >= vmmsOdometer) return null;
  return new UnprocessableEntityException({
    statusCode: 422,
    code: 'ODOMETER_BELOW_VMMS',
    message: `Odometer can't be lower than VMMMS's reading, ${vmmsOdometer.toLocaleString('en-US')} km.`,
    last: vmmsOdometer,
  });
}

/**
 * AC-31: the closing reading asked for at verify is at least the opening one. Null when it is
 * fine or not given.
 */
export function closingOdometerProblem(
  closing: number | undefined | null,
  opening: number,
): BadRequestException | null {
  if (closing === undefined || closing === null || closing >= opening) {
    return null;
  }
  return new BadRequestException({
    statusCode: 400,
    code: 'CLOSING_ODOMETER_BELOW_OPENING',
    message: `The closing reading can't be lower than the opening one, ${opening.toLocaleString('en-US')} km.`,
    last: opening,
  });
}

/**
 * AC-31: the reading a repair event carries. VMMS takes 1 or more, so a 0 (a truck with no
 * reading yet) is left out rather than refused.
 */
export function serviceOdometer(reading: number | null | undefined) {
  return typeof reading === 'number' && reading >= 1 ? reading : undefined;
}
