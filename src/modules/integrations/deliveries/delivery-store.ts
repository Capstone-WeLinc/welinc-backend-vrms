import { Injectable } from '@nestjs/common';
import type { DeliveryKind, Prisma } from '@prisma/client';
import { PrismaService } from '../../../shared/prisma.service';
import type { VersionColumn } from './delivery-kinds';
import { LEASE_EXPIRED, LEASE_MS, type RowUpdate } from './retry-rule';
import { publish, queueMessage } from '../../notifications/notify-channel';

/** A row the worker claimed. `attempts` already counts the send about to happen. */
export type ClaimedDelivery = {
  id: string;
  kind: DeliveryKind;
  payload: Prisma.JsonObject;
  attempts: number;
  firstAttemptAt: Date;
  repairTicketId: string | null;
};

export const CLAIM_LIMIT = 50;
/** One email takes at most this many of a person's other due rows. */
export const PEER_LIMIT = 200;

/** A versioned row's number, saved on its ticket once the other system took it. */
export type SentVersion = {
  repairTicketId: string;
  eventVersion: number;
  column: VersionColumn;
};

/**
 * Spec 0029 (child 0004): the outbox's SQL, kept apart from the worker so the worker's logic is
 * tested without a database.
 */
@Injectable()
export class DeliveryStore {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Claims up to 50 due rows in one transaction. For rows with a ticket, only the head of each
   * (target, ticket) line is eligible: the oldest row still `PENDING` or `FAILED`, so a failed
   * row blocks its line until it is retried or dismissed (AC-21). Rows with no ticket are claimed
   * when due. A row with `waitsForId` also waits until that row is sent or dismissed (child 0005). Each claimed row is leased for 60 s and its attempt is counted now, with
   * `lease_expired` as its error until the send's answer overwrites it, so a worker that dies
   * mid send leaves a counted attempt and the row comes back after the lease.
   */
  async claim(now: Date): Promise<ClaimedDelivery[]> {
    return this.prisma.$transaction(async (tx) => {
      // One claimer at a time across replicas; SKIP LOCKED and the recheck below cover the rest
      const [{ locked }] = await tx.$queryRaw<{ locked: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtextextended('integration.delivery-claim', 0)) AS locked
      `;
      if (!locked) return [];
      const due = await tx.$queryRaw<{ id: string }[]>`
        WITH heads AS (
          SELECT DISTINCT ON (target, repair_ticket_id) id
          FROM deliveries
          WHERE status IN ('PENDING', 'FAILED') AND repair_ticket_id IS NOT NULL
          ORDER BY target, repair_ticket_id, seq
        )
        SELECT d.id
        FROM deliveries d
        WHERE d.status = 'PENDING'
          AND d.next_attempt_at <= ${now}
          AND (d.repair_ticket_id IS NULL OR d.id IN (SELECT id FROM heads))
          -- Child 0005, AC-28: a row that waits for another goes once that one is sent or dismissed
          AND (d.waits_for_id IS NULL OR EXISTS (
            SELECT 1 FROM deliveries w
            WHERE w.id = d.waits_for_id AND w.status IN ('SENT', 'DISMISSED')
          ))
        ORDER BY d.seq
        LIMIT ${CLAIM_LIMIT}
        FOR UPDATE OF d SKIP LOCKED
      `;
      if (due.length === 0) return [];
      const lease = new Date(now.getTime() + LEASE_MS);
      return tx.$queryRaw<ClaimedDelivery[]>`
        UPDATE deliveries SET
          attempts = attempts + 1,
          first_attempt_at = COALESCE(first_attempt_at, ${now}),
          last_attempt_at = ${now},
          next_attempt_at = ${lease},
          last_status_code = NULL,
          last_error = ${LEASE_EXPIRED}
        WHERE id = ANY(${due.map((r) => r.id)}::uuid[])
          AND status = 'PENDING'
        RETURNING
          id,
          kind::text AS kind,
          payload,
          attempts,
          first_attempt_at AS "firstAttemptAt",
          repair_ticket_id AS "repairTicketId"
      `;
    });
  }

  /**
   * Spec 0031, AC-23: takes every other due email row of one person, leased and counted like
   * `claim`, so the worker sends them in the same email. Rows another worker holds are skipped.
   */
  async claimEmailPeers(
    recipientUserId: string,
    now: Date,
    exclude: string[],
  ): Promise<ClaimedDelivery[]> {
    const lease = new Date(now.getTime() + LEASE_MS);
    return this.prisma.$queryRaw<ClaimedDelivery[]>`
      UPDATE deliveries SET
        attempts = attempts + 1,
        first_attempt_at = COALESCE(first_attempt_at, ${now}),
        last_attempt_at = ${now},
        next_attempt_at = ${lease},
        last_status_code = NULL,
        last_error = ${LEASE_EXPIRED}
      WHERE id IN (
        SELECT id FROM deliveries
        WHERE kind = 'NOTIFICATION_EMAIL'
          AND status = 'PENDING'
          AND next_attempt_at <= ${now}
          AND payload->>'recipientUserId' = ${recipientUserId}
          AND NOT (id = ANY(${exclude}::uuid[]))
        ORDER BY seq
        LIMIT ${PEER_LIMIT}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING
        id,
        kind::text AS kind,
        payload,
        attempts,
        first_attempt_at AS "firstAttemptAt",
        repair_ticket_id AS "repairTicketId"
    `;
  }

  /** AC-22: claimed email rows with nothing left to send are dismissed with the reason. */
  async dismissClaimed(ids: string[], reason: string): Promise<void> {
    if (!ids.length) return;
    await this.prisma.delivery.updateMany({
      where: { id: { in: ids }, status: 'PENDING' },
      data: { status: 'DISMISSED', dismissReason: reason, lastError: null },
    });
    // Outside a ticket transaction: published right after the write
    await publish(this.prisma, [queueMessage('deliveries')]);
  }

  /** The last version the other system accepted for this ticket (0 before the first message). */
  async eventVersion(
    repairTicketId: string,
    column: VersionColumn,
  ): Promise<number> {
    const ticket = await this.prisma.repairTicket.findUnique({
      where: { id: repairTicketId },
      select: { vmmsEventVersion: true, bmsEventVersion: true },
    });
    return ticket?.[column] ?? 0;
  }

  /**
   * Writes a send's outcome. Only a row still `PENDING` is touched (it is still this worker's
   * lease). A sent versioned row saves its version on the ticket in the same transaction.
   */
  async settle(
    id: string,
    update: RowUpdate,
    now: Date,
    version?: SentVersion,
  ): Promise<void> {
    const data: Prisma.DeliveryUpdateManyMutationInput =
      update.status === 'SENT'
        ? {
            status: 'SENT',
            sentAt: now,
            lastStatusCode: update.lastStatusCode,
            lastError: null,
          }
        : update.status === 'FAILED'
          ? {
              status: 'FAILED',
              lastStatusCode: update.lastStatusCode,
              lastError: update.lastError,
            }
          : {
              nextAttemptAt: update.nextAttemptAt,
              lastStatusCode: update.lastStatusCode,
              lastError: update.lastError,
            };
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.delivery.updateMany({
        where: { id, status: 'PENDING' },
        data,
      });
      await publish(tx, [queueMessage('deliveries')]);
      if (count === 1 && update.status === 'SENT' && version) {
        // Raw SQL on purpose: Prisma's @updatedAt would move the ticket's updatedAt and make
        // every open edit dialog on it stale, for a change no person made
        if (version.column === 'bmsEventVersion') {
          await tx.$executeRaw`
            UPDATE repair_tickets
            SET bms_event_version = GREATEST(bms_event_version, ${version.eventVersion})
            WHERE id = ${version.repairTicketId}::uuid
          `;
        } else {
          await tx.$executeRaw`
            UPDATE repair_tickets
            SET vmms_event_version = GREATEST(vmms_event_version, ${version.eventVersion})
            WHERE id = ${version.repairTicketId}::uuid
          `;
        }
      }
    });
  }
}
