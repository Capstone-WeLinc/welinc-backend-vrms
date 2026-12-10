import { BadRequestException } from '@nestjs/common';
import { OutsourcedJobState, Prisma, RepairStatus } from '@prisma/client';
import { OPEN_STATUSES } from './ticket-statuses';

export const LATE_OPEN_STATUSES: RepairStatus[] = OPEN_STATUSES.filter(
  (status) => status !== RepairStatus.PENDING_APPROVAL,
);

export const REPAIR_STAGES = [
  'waiting',
  'working',
  'signoff',
  'noMechanic',
  'notStarted',
  'inRepair',
  'onHold',
  'outside',
] as const;

export type RepairStage = (typeof REPAIR_STAGES)[number];

export type LateShopJobInput = {
  state: OutsourcedJobState;
  expectedAt: Date;
};

export type LateTicketInput = {
  repairStatus: RepairStatus;
  dueAt: Date | null;
  outsourcedJobs?: readonly LateShopJobInput[];
  /**
   * Spec 0049, AC-14: the open hold (`ended_at IS NULL`), loaded by every select that feeds
   * isLate. An On hold ticket is late only by its expected date, never by dueAt.
   */
  holds?: readonly { expectedAt: Date }[];
};

/** Spec 0049, AC-14: the open hold filter every lateness read shares. */
export const OPEN_HOLD = { endedAt: null } as const;

/** The open hold as a select, for the rows that feed isLate. */
export const openHoldLateSelect = {
  where: OPEN_HOLD,
  select: { expectedAt: true },
  take: 1,
} as const;

/** Spec 0049, AC-14: an On hold ticket whose open hold is past its expected date. */
export function holdLate(
  ticket: Pick<LateTicketInput, 'repairStatus' | 'holds'>,
  now: Date,
): boolean {
  if (ticket.repairStatus !== RepairStatus.ON_HOLD) return false;
  return (ticket.holds ?? []).some((hold) => hold.expectedAt < now);
}

/** The active AT_SHOP outside job past its expected return date, or null. */
export function lateShopJob<T extends LateShopJobInput>(
  ticket: { repairStatus: RepairStatus; outsourcedJobs?: readonly T[] },
  now: Date,
): T | null {
  if (!LATE_OPEN_STATUSES.includes(ticket.repairStatus)) return null;
  return (
    (ticket.outsourcedJobs ?? []).find(
      (job) => job.state === OutsourcedJobState.AT_SHOP && job.expectedAt < now,
    ) ?? null
  );
}

/**
 * AC-8: open (not PENDING_APPROVAL) past dueAt, or an active AT_SHOP job past expectedAt. Spec
 * 0049, AC-14: On hold is late only when its open hold's expected date has passed.
 */
export function isLate(ticket: LateTicketInput, now: Date): boolean {
  if (!LATE_OPEN_STATUSES.includes(ticket.repairStatus)) return false;
  if (ticket.repairStatus === RepairStatus.ON_HOLD)
    return holdLate(ticket, now);
  if (ticket.dueAt !== null && ticket.dueAt < now) return true;
  return lateShopJob(ticket, now) !== null;
}

/** The late statuses that read dueAt (every one but On hold). */
const DUE_LATE_STATUSES = LATE_OPEN_STATUSES.filter(
  (status) => status !== RepairStatus.ON_HOLD,
);

/** Spec 0049, AC-14: On hold with its open hold past the expected date, as a where. */
export function holdLateWhere(now: Date): Prisma.RepairTicketWhereInput {
  return {
    repairStatus: RepairStatus.ON_HOLD,
    holds: { some: { ...OPEN_HOLD, expectedAt: { lt: now } } },
  };
}

/** AC-8 as a Prisma where, matching isLate for GET /vrms/repairs?overdue=1. */
export function lateTicketWhere(now: Date): Prisma.RepairTicketWhereInput {
  return {
    OR: [
      {
        repairStatus: { in: DUE_LATE_STATUSES },
        OR: [
          { dueAt: { lt: now } },
          {
            outsourcedJobs: {
              some: {
                state: OutsourcedJobState.AT_SHOP,
                expectedAt: { lt: now },
              },
            },
          },
        ],
      },
      holdLateWhere(now),
    ],
  };
}

/** Negation of isLate on open non-pending tickets, preserving nullable dueAt rows. */
export function notLateTicketWhere(now: Date): Prisma.RepairTicketWhereInput {
  return {
    OR: [
      {
        repairStatus: { not: RepairStatus.ON_HOLD },
        OR: [{ dueAt: null }, { dueAt: { gte: now } }],
        outsourcedJobs: {
          none: {
            state: OutsourcedJobState.AT_SHOP,
            expectedAt: { lt: now },
          },
        },
      },
      {
        repairStatus: RepairStatus.ON_HOLD,
        holds: { none: { ...OPEN_HOLD, expectedAt: { lt: now } } },
      },
    ],
  };
}

/** Pulse bar stage filter on GET /vrms/repairs?stage=. */
export function stageWhere(
  raw: string,
  now: Date,
): Prisma.RepairTicketWhereInput {
  const stage = REPAIR_STAGES.find((candidate) => candidate === raw);
  if (!stage) {
    throw new BadRequestException({
      statusCode: 400,
      code: 'VALIDATION_FAILED',
      message: `stage must be one of ${REPAIR_STAGES.join(', ')}`,
    });
  }
  switch (stage) {
    case 'waiting':
      return {
        repairStatus: { in: [RepairStatus.OPEN, RepairStatus.ASSIGNED] },
        ...notLateTicketWhere(now),
      };
    case 'working':
      return {
        repairStatus: {
          in: [
            RepairStatus.IN_PROGRESS,
            RepairStatus.ON_HOLD,
            RepairStatus.OUTSOURCED,
          ],
        },
        ...notLateTicketWhere(now),
      };
    case 'signoff':
      return {
        repairStatus: RepairStatus.FOR_VERIFICATION,
        ...notLateTicketWhere(now),
      };
    case 'noMechanic':
      return { repairStatus: RepairStatus.OPEN };
    case 'notStarted':
      return { repairStatus: RepairStatus.ASSIGNED };
    case 'inRepair':
      return { repairStatus: RepairStatus.IN_PROGRESS };
    case 'onHold':
      return { repairStatus: RepairStatus.ON_HOLD };
    case 'outside':
      return { repairStatus: RepairStatus.OUTSOURCED };
  }
}
