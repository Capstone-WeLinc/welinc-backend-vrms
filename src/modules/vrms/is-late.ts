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
};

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

/** AC-8: open (not PENDING_APPROVAL) past dueAt, or an active AT_SHOP job past expectedAt. */
export function isLate(ticket: LateTicketInput, now: Date): boolean {
  if (!LATE_OPEN_STATUSES.includes(ticket.repairStatus)) return false;
  if (ticket.dueAt !== null && ticket.dueAt < now) return true;
  return lateShopJob(ticket, now) !== null;
}

/** AC-8 as a Prisma where, matching isLate for GET /vrms/repairs?overdue=1. */
export function lateTicketWhere(now: Date): Prisma.RepairTicketWhereInput {
  return {
    repairStatus: { in: LATE_OPEN_STATUSES },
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
  };
}

/** Negation of isLate on open non-pending tickets, preserving nullable dueAt rows. */
export function notLateTicketWhere(now: Date): Prisma.RepairTicketWhereInput {
  return {
    OR: [{ dueAt: null }, { dueAt: { gte: now } }],
    outsourcedJobs: {
      none: {
        state: OutsourcedJobState.AT_SHOP,
        expectedAt: { lt: now },
      },
    },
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
