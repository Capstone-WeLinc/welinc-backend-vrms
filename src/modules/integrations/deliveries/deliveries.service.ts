import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  type DeliveryKind,
  type DeliveryStatus,
  type DeliveryTarget,
} from '@prisma/client';
import { PrismaService } from '../../../shared/prisma.service';
import {
  type Actor,
  auditData,
  decodeCursor,
  deliveryEvent,
  encodeCursor,
  olderThan,
} from '../../vrms/audit-events';
import { makeModel } from '../../vrms/vehicle-model';
import { CHANGE_REASON, queueBmsRepairUpdate } from '../bms/bms-repair-updates';
import { queueVmmsRepairEvent } from '../vmms-repair-events';
import { publish, queueMessage } from '../../notifications/notify-channel';

// Spec 0029 (child 0004), AC-22: the Deliveries tab of the Audit Logs page. Reading needs
// audit.view (the route checks it); Retry and Dismiss need integration.respond.

/** A row still retrying after this many attempts shows a warning, so a missing grant is seen. */
export const WARN_AFTER_ATTEMPTS = 3;

export type DeliveryListQuery = {
  status?: DeliveryStatus;
  target?: DeliveryTarget;
  kind?: DeliveryKind;
  /** Spec 0045, AC-27: the top bar's garage; rows with no ticket drop out. */
  garageId?: string;
  cursor?: string;
  limit?: number;
};

const VEHICLE = {
  select: { id: true, plateNumber: true, make: true, model: true },
} satisfies Prisma.VehicleDefaultArgs;

const ROW_SELECT = {
  id: true,
  createdAt: true,
  target: true,
  kind: true,
  status: true,
  // Only for the two words present() reads; the list never sends the payload itself
  payload: true,
  attempts: true,
  lastStatusCode: true,
  lastError: true,
  repairTicket: {
    select: { id: true, repairNumber: true, vehicle: VEHICLE },
  },
  referral: { select: { id: true, workOrderNumber: true, vehicle: VEHICLE } },
  retirementRequest: { select: { vehicle: VEHICLE } },
  registerRequest: {
    select: { plateNumber: true, model: true, vehicle: VEHICLE },
  },
} satisfies Prisma.DeliverySelect;

type Row = Prisma.DeliveryGetPayload<{ select: typeof ROW_SELECT }>;

/**
 * Spec 0045, AC-18: the truck a message is about: the ticket's, else the referral's, the
 * retirement request's or the register request's (which may not have a truck yet).
 */
function truckOf(row: Row) {
  const vehicle =
    row.repairTicket?.vehicle ??
    row.referral?.vehicle ??
    row.retirementRequest?.vehicle ??
    row.registerRequest?.vehicle;
  if (vehicle) {
    return {
      id: vehicle.id,
      plate: vehicle.plateNumber,
      model: makeModel(vehicle.make, vehicle.model),
    };
  }
  const asked = row.registerRequest;
  return asked ? { id: null, plate: asked.plateNumber, model: '' } : null;
}

/** A word the message itself carries, or null when this kind has none. */
function payloadWord(payload: Prisma.JsonValue, key: string): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  const value = payload[key];
  return typeof value === 'string' ? value : null;
}

function present(row: Row, waitingBehind: boolean) {
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    target: row.target,
    kind: row.kind,
    // What tells two messages about one truck apart; an expedite answer's is its decision
    eventType:
      payloadWord(row.payload, 'eventType') ??
      payloadWord(row.payload, 'decision'),
    repairStatus: payloadWord(row.payload, 'repairStatus'),
    status: row.status,
    attempts: row.attempts,
    lastStatusCode: row.lastStatusCode,
    lastError: row.lastError,
    ticket: row.repairTicket
      ? {
          id: row.repairTicket.id,
          repairNumber: row.repairTicket.repairNumber,
        }
      : null,
    referral: row.referral
      ? {
          id: row.referral.id,
          workOrderNumber: row.referral.workOrderNumber,
        }
      : null,
    truck: truckOf(row),
    waitingBehind,
    warning: row.status === 'PENDING' && row.attempts >= WARN_AFTER_ATTEMPTS,
  };
}

/** A payload without its peso amount, for a caller without ticket.costs.view (AC-16). */
function maskPayload(payload: Prisma.JsonValue, viewCosts: boolean) {
  if (
    viewCosts ||
    !payload ||
    typeof payload !== 'object' ||
    Array.isArray(payload)
  ) {
    return payload;
  }
  const rest = { ...payload };
  delete rest.estimatedRepairCost;
  return rest;
}

/** The list's sections, in order: failed, still sending, then sent and dismissed. */
const PARTS = [
  { code: 'F', statuses: ['FAILED'] },
  { code: 'P', statuses: ['PENDING'] },
  { code: 'O', statuses: ['SENT', 'DISMISSED'] },
] satisfies { code: string; statuses: DeliveryStatus[] }[];

/** The cursor names its section and the last row, so a page can end in any of them. */
function encodeListCursor(part: number, row: { createdAt: Date; id: string }) {
  return `${PARTS[part].code}.${encodeCursor(row)}`;
}

function decodeListCursor(cursor: string) {
  const part = PARTS.findIndex((p) => p.code === cursor.slice(0, 1));
  if (part < 0 || cursor[1] !== '.') {
    throw new BadRequestException('Invalid cursor');
  }
  return { part, at: decodeCursor(cursor.slice(2)) };
}

@Injectable()
export class DeliveriesService {
  private readonly logger = new Logger(DeliveriesService.name);

  constructor(private readonly prisma: PrismaService) {}

  async list(query: DeliveryListQuery) {
    const limit = Math.min(Math.max(query.limit ?? 25, 1), 100);
    const cursor = query.cursor ? decodeListCursor(query.cursor) : null;
    const ofGarage: Prisma.DeliveryWhereInput = query.garageId
      ? { repairTicket: { is: { garageId: query.garageId } } }
      : {};
    const base: Prisma.DeliveryWhereInput = {
      ...(query.status && { status: query.status }),
      ...(query.target && { target: query.target }),
      ...(query.kind && { kind: query.kind }),
      // Unless asked for, email and push show only when they failed: they bury the messages to
      // VMMS and BMS
      ...(!query.target &&
        !query.kind && {
          NOT: {
            target: { in: ['EMAIL', 'PUSH'] },
            status: { not: 'FAILED' },
          },
        }),
    };

    const rows: { row: Row; part: number }[] = [];
    // Sections before the cursor's are already past
    for (let part = cursor?.part ?? 0; part < PARTS.length; part++) {
      if (rows.length > limit) break;
      const found = await this.prisma.delivery.findMany({
        where: {
          AND: [
            base,
            { status: { in: PARTS[part].statuses } },
            ofGarage,
            ...(cursor && cursor.part === part ? [olderThan(cursor.at)] : []),
          ],
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1 - rows.length,
        select: ROW_SELECT,
      });
      rows.push(...found.map((row) => ({ row, part })));
    }

    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const held = await this.heldBack(page.map((r) => r.row));
    const failedCount = await this.prisma.delivery.count({
      where: { status: 'FAILED', ...ofGarage },
    });
    return {
      items: page.map((r) => present(r.row, held.has(r.row.id))),
      nextCursor:
        rows.length > limit && last
          ? encodeListCursor(last.part, last.row)
          : null,
      failedCount,
    };
  }

  /**
   * Spec 0045, AC-19: the PENDING rows held back by a failed one. A row is held when an older
   * row (`seq`) of the same target and ticket failed, when the row it waits for failed, or when
   * that row is itself held back.
   */
  private async heldBack(rows: Row[]): Promise<Set<string>> {
    const ids = rows.filter((r) => r.status === 'PENDING').map((r) => r.id);
    if (ids.length === 0) return new Set();
    const held = await this.prisma.$queryRaw<{ id: string }[]>`
      WITH RECURSIVE chain AS (
        SELECT d.id AS root, d.id, d.seq, d.target, d.repair_ticket_id, d.waits_for_id, d.status
        FROM deliveries d
        WHERE d.id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
        UNION
        SELECT c.root, w.id, w.seq, w.target, w.repair_ticket_id, w.waits_for_id, w.status
        FROM chain c JOIN deliveries w ON w.id = c.waits_for_id
        WHERE c.status = 'PENDING'
      )
      SELECT DISTINCT c.root AS id FROM chain c
      WHERE (c.id <> c.root AND c.status = 'FAILED')
        OR (c.status = 'PENDING' AND EXISTS (
          SELECT 1 FROM deliveries f
          WHERE f.status = 'FAILED' AND f.target = c.target
            AND f.repair_ticket_id = c.repair_ticket_id AND f.seq < c.seq))`;
    return new Set(held.map((row) => row.id));
  }

  /** The side panel: the row, its payload and every attempt fact. */
  async detail(id: string, viewCosts = false) {
    const row = await this.prisma.delivery.findUnique({
      where: { id },
      select: {
        ...ROW_SELECT,
        firstAttemptAt: true,
        lastAttemptAt: true,
        nextAttemptAt: true,
        sentAt: true,
        manualRetryCount: true,
        dismissReason: true,
      },
    });
    if (!row) throw notFound();
    const held = await this.heldBack([row]);
    return {
      ...present(row, held.has(row.id)),
      payload: maskPayload(row.payload, viewCosts),
      firstAttemptAt: row.firstAttemptAt?.toISOString() ?? null,
      lastAttemptAt: row.lastAttemptAt?.toISOString() ?? null,
      nextAttemptAt: row.nextAttemptAt.toISOString(),
      sentAt: row.sentAt?.toISOString() ?? null,
      manualRetryCount: row.manualRetryCount,
      dismissReason: row.dismissReason,
    };
  }

  /** A failed row starts a fresh retry window, sent on the worker's next tick. */
  async retry(id: string, user: Actor, viewCosts = false) {
    await this.decide(id, user, 'DELIVERY_RETRIED', null, (now) => ({
      status: 'PENDING',
      attempts: 0,
      firstAttemptAt: null,
      nextAttemptAt: now,
      lastAttemptAt: null,
      manualRetryCount: { increment: 1 },
    }));
    return this.detail(id, viewCosts);
  }

  /**
   * A failed row is set aside with a reason, which unblocks the later rows for its ticket. No
   * version number is used up, since versions are assigned at send. A dismissed retirement
   * request is cancelled: the truck takes tickets again and VMMS hears the repair is done.
   */
  async dismiss(id: string, reason: string, user: Actor, viewCosts = false) {
    await this.decide(
      id,
      user,
      'DELIVERY_DISMISSED',
      reason,
      () => ({ status: 'DISMISSED', dismissReason: reason }),
      // AC-22: a dismissed BMS repair update is replaced by a fresh one with the ticket's
      // current state, so BMS never keeps a stale return date (child 0003)
      async (tx, row) => {
        // Both read the ticket to queue a message, so take the row lock a status move takes:
        // a move in between would otherwise be followed by the older state
        if (row.repairTicketId) {
          await tx.$queryRaw`SELECT id FROM repair_tickets WHERE id = ${row.repairTicketId}::uuid FOR NO KEY UPDATE`;
        }
        if (row.kind === 'REPAIR_UPDATE' && row.repairTicketId) {
          await queueBmsRepairUpdate(
            tx,
            row.repairTicketId,
            CHANGE_REASON.resent,
          );
        }
        if (row.kind === 'RETIREMENT_REQUEST' && row.repairTicketId) {
          await cancelRetirement(tx, row.repairTicketId, reason);
        }
      },
    );
    return this.detail(id, viewCosts);
  }

  private async decide(
    id: string,
    user: Actor,
    action: 'DELIVERY_RETRIED' | 'DELIVERY_DISMISSED',
    note: string | null,
    data: (now: Date) => Prisma.DeliveryUpdateManyMutationInput,
    after?: (
      tx: Prisma.TransactionClient,
      row: { kind: DeliveryKind; repairTicketId: string | null },
    ) => Promise<void>,
  ) {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.delivery.findUnique({
        where: { id },
        select: { kind: true, target: true, repairTicketId: true },
      });
      if (!row) throw notFound();
      // Only a FAILED row moves: the worker never touches one, so this can't race a send
      const { count } = await tx.delivery.updateMany({
        where: { id, status: 'FAILED' },
        data: data(now),
      });
      if (count === 0) {
        throw new ConflictException({
          statusCode: 409,
          code: 'NOT_FAILED',
          message: 'Only a failed message can be retried or dismissed.',
        });
      }
      await publish(tx, [queueMessage('deliveries')]);
      await tx.auditLog.create({
        data: {
          repairTicketId: row.repairTicketId,
          ...auditData(user, deliveryEvent(action, row, note), now),
        },
      });
      await after?.(tx, row);
    });
    this.logger.log(`Delivery ${id}: ${action} by ${user.email}`);
  }
}

/**
 * No answer will come for a dismissed request, so it stops waiting. The close sent no COMPLETED
 * (child 0005, AC-28), so it goes now. A request VMMS already decided is left as it is.
 */
async function cancelRetirement(
  tx: Prisma.TransactionClient,
  repairTicketId: string,
  reason: string,
) {
  const { count } = await tx.retirementRequest.updateMany({
    where: { repairTicketId, status: 'WAITING' },
    data: {
      status: 'CANCELLED',
      decisionReason: reason,
      decidedAt: new Date(),
    },
  });
  if (count) await queueVmmsRepairEvent(tx, repairTicketId, 'COMPLETED');
}

function notFound() {
  return new NotFoundException({
    statusCode: 404,
    code: 'DELIVERY_NOT_FOUND',
    message: 'This message was not found.',
  });
}
