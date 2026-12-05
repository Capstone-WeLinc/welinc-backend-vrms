import { Injectable } from '@nestjs/common';
import { AiJob, AiJobKind, Prisma } from '@prisma/client';
import { PrismaService } from '../../../shared/prisma.service';

/** Longer than any single provider call; a run past it is reclaimed (spec 0042, AC-6). */
export const LEASE_MS = 3 * 60_000;
/** The wait before the second and third try; a third failure ends the job. */
export const RETRY_DELAYS_MS = [30_000, 120_000];

type Client = Pick<Prisma.TransactionClient, '$executeRaw' | 'aiJob'>;

const leaseFrom = (now: Date) => new Date(now.getTime() + LEASE_MS);

function isUniqueClash(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
  );
}

/** The enqueue write on its own, for code that has a transaction but not the queue (AC-6). */
export async function enqueueAiJobs(
  client: Pick<Prisma.TransactionClient, '$executeRaw'>,
  kind: AiJobKind,
  ticketIds: string[],
): Promise<void> {
  for (const ticketId of ticketIds) {
    await client.$executeRaw`
      INSERT INTO ai_jobs (id, kind, repair_ticket_id)
      VALUES (gen_random_uuid(), ${kind}::"AiJobKind", ${ticketId}::uuid)
      ON CONFLICT (kind, repair_ticket_id) WHERE status = 'PENDING'
      DO UPDATE SET run_after = now(), attempts = 0, updated_at = now()
    `;
  }
}

/**
 * The ai_jobs queue: one waiting and one running job per ticket and kind. Every write that ends a
 * run is guarded by the lease it was claimed with, so a slow worker never overwrites a reclaim.
 */
@Injectable()
export class AiJobQueue {
  constructor(private readonly prisma: PrismaService) {}

  /** Queues work, inside the caller's transaction when given. A waiting job covers a new one. */
  enqueue(
    kind: AiJobKind,
    ticketIds: string[],
    client: Client = this.prisma,
  ): Promise<void> {
    return enqueueAiJobs(client, kind, ticketIds);
  }

  /**
   * Takes the next due job of the given kinds, or one whose lease ran out (a crash or deploy, which
   * counts as a try). Commits before the caller does any work.
   */
  async claim(kinds: AiJobKind[], now = new Date()): Promise<AiJob | null> {
    if (!kinds.length) return null;
    for (;;) {
      const claimed = await this.prisma.$transaction(async (tx) => {
        const [row] = await tx.$queryRaw<{ id: string }[]>`
          SELECT j.id::text AS id FROM ai_jobs j
          WHERE j.kind::text IN (${Prisma.join(kinds)})
            AND ((j.status = 'PENDING' AND j.run_after <= ${now}
                  AND NOT EXISTS (
                    SELECT 1 FROM ai_jobs r
                    WHERE r.status = 'RUNNING' AND r.kind = j.kind
                      AND r.repair_ticket_id = j.repair_ticket_id))
              OR (j.status = 'RUNNING' AND j.locked_until < ${now}))
          ORDER BY j.run_after, j.created_at
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        `;
        if (!row) return null;
        const job = await tx.aiJob.findUniqueOrThrow({ where: { id: row.id } });
        const reclaimed = job.status === 'RUNNING';
        const attempts = job.attempts + (reclaimed ? 1 : 0);
        const exhausted = attempts > RETRY_DELAYS_MS.length;
        return tx.aiJob.update({
          where: { id: job.id },
          data: exhausted
            ? { status: 'FAILED', attempts, lockedUntil: null }
            : { status: 'RUNNING', attempts, lockedUntil: leaseFrom(now) },
        });
      });
      if (!claimed || claimed.status === 'RUNNING') return claimed;
    }
  }

  /**
   * A manual run starts as RUNNING. Null while another job or run holds a live lease; a waiting
   * job never blocks it.
   */
  async claimManual(
    kind: AiJobKind,
    ticketId: string,
    userId: string,
    now = new Date(),
  ): Promise<AiJob | null> {
    const dead = await this.prisma.aiJob.findFirst({
      where: {
        kind,
        repairTicketId: ticketId,
        status: 'RUNNING',
        lockedUntil: { lt: now },
      },
    });
    // A run that died goes back to waiting, so its other issues are not forgotten
    if (dead) await this.backToPending(dead, { runAfter: now });
    try {
      return await this.prisma.aiJob.create({
        data: {
          kind,
          repairTicketId: ticketId,
          status: 'RUNNING',
          manual: true,
          requestedByUserId: userId,
          lockedUntil: leaseFrom(now),
        },
      });
    } catch (err) {
      if (isUniqueClash(err)) return null;
      throw err;
    }
  }

  async finish(job: AiJob): Promise<void> {
    await this.settle(job, { status: 'DONE', lockedUntil: null });
  }

  /** The pause: wait until `until` without using a try. */
  async defer(job: AiJob, until: Date): Promise<void> {
    await this.backToPending(job, { runAfter: until });
  }

  /** A failed try. Answers true when the job has now failed for good. */
  async fail(job: AiJob, error: string, now = new Date()): Promise<boolean> {
    const lastError = error.slice(0, 300);
    const attempts = job.attempts + 1;
    const delay = RETRY_DELAYS_MS[job.attempts];
    if (delay === undefined) {
      await this.settle(job, {
        status: 'FAILED',
        attempts,
        lastError,
        lockedUntil: null,
      });
      return true;
    }
    await this.backToPending(job, {
      attempts,
      lastError,
      runAfter: new Date(now.getTime() + delay),
    });
    return false;
  }

  /** Back to waiting, or merged into a job that is already waiting (it covers this one). */
  private async backToPending(
    job: AiJob,
    data: { runAfter: Date; attempts?: number; lastError?: string },
  ): Promise<void> {
    try {
      await this.settle(job, {
        ...data,
        status: 'PENDING',
        manual: false,
        requestedByUserId: null,
        lockedUntil: null,
      });
    } catch (err) {
      if (!isUniqueClash(err)) throw err;
      await this.settle(job, { status: 'DONE', lockedUntil: null });
    }
  }

  private async settle(
    job: AiJob,
    data: Prisma.AiJobUpdateManyMutationInput,
  ): Promise<void> {
    await this.prisma.aiJob.updateMany({
      where: { id: job.id, status: 'RUNNING', lockedUntil: job.lockedUntil },
      data,
    });
  }
}
