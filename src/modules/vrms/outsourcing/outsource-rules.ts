import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  OutsourcedJob,
  OutsourcedJobState,
  RepairStatus,
} from '@prisma/client';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { STATUS_LABELS } from '../ticket-statuses';
import { findMove } from '../ticket-transitions';

// Spec 0038: the pure rules of outside shop jobs, shared by the service and its tests.

export const OPEN_JOB_STATES: OutsourcedJobState[] = [
  OutsourcedJobState.AT_SHOP,
  OutsourcedJobState.AWAITING_APPROVAL,
];

/** 0002 AC-15: a send may start from these (M9's from list). */
export const SENDABLE_STATUSES: readonly RepairStatus[] = findMove(
  RepairStatus.OPEN,
  RepairStatus.OUTSOURCED,
)!.from;

/** 0002 AC-15: how far back a send may be dated, and how far out the shop may promise. */
export const MAX_SENT_BACK_DAYS = 7;
export const MAX_EXPECTED_DAYS = 90;
/** A browser clock a little ahead of ours is not "in the future". */
export const CLOCK_SKEW_MS = 2 * 60_000;
const DAY_MS = 24 * 3_600_000;

/** The job order number: the ticket's number, then -S and the job's sequence (0038, Value sourcing). */
export function jobOrderNumber(repairNumber: string, sequence: number): string {
  return `${repairNumber}-S${sequence}`;
}

/** 0002 AC-15: the draft of the work requested, one line per issue. */
export function workRequestedDraft(issues: { description: string }[]): string {
  return issues
    .map((issue, i) => `Issue ${i + 1}: ${issue.description.trim()}`)
    .join('\n');
}

/** 0002 AC-15: the send dates, as a plain problem or null. */
export function sendDatesProblem(
  sentAt: Date,
  expectedAt: Date,
  now: Date,
): string | null {
  if (sentAt.getTime() > now.getTime() + CLOCK_SKEW_MS) {
    return "The send date can't be in the future.";
  }
  if (sentAt.getTime() < now.getTime() - MAX_SENT_BACK_DAYS * DAY_MS) {
    return `The send date can be at most ${MAX_SENT_BACK_DAYS} days back.`;
  }
  if (expectedAt.getTime() <= sentAt.getTime()) {
    return 'The expected return must be after the send date.';
  }
  if (expectedAt.getTime() > sentAt.getTime() + MAX_EXPECTED_DAYS * DAY_MS) {
    return `The expected return can be at most ${MAX_EXPECTED_DAYS} days after the send date.`;
  }
  return null;
}

/**
 * 0038 AC-3: who sees a shop job's own money (authorized amount, final cost, its receipts and
 * job order): ticket.outsource.costs or ticket.costs.view, and approvers while it waits for them.
 */
export function canSeeJobMoney(
  ability: AppAbility,
  job: Pick<OutsourcedJob, 'state'>,
): boolean {
  return (
    ability.can('ticket.outsource.costs', 'Permission') ||
    ability.can('ticket.costs.view', 'Permission') ||
    (job.state === OutsourcedJobState.AWAITING_APPROVAL &&
      ability.can('ticket.outsource.approve', 'Permission'))
  );
}

/** 0038 AC-3: setting an authorized amount and closing need the money right itself. */
export function canHandleJobMoney(ability: AppAbility): boolean {
  return ability.can('ticket.outsource.costs', 'Permission');
}

const money = (value: unknown) => (value == null ? null : Number(value));
const iso = (value: Date | null) => value?.toISOString() ?? null;

/** One job for the API, money per AC-3. */
export function presentJob(
  job: OutsourcedJob,
  repairNumber: string,
  ability: AppAbility,
  /** The stored job order PDF, or null while it isn't ready (0002 AC-26). */
  jobOrderId: string | null = null,
) {
  const moneyVisible = canSeeJobMoney(ability, job);
  return {
    id: job.id,
    jobOrderId,
    jobOrderNumber: jobOrderNumber(repairNumber, job.sequence),
    sequence: job.sequence,
    state: job.state,
    vmmsProviderId: job.vmmsProviderId,
    shopName: job.shopName,
    reasonName: job.reasonName,
    reasonNote: job.reasonNote,
    freeMechanicsAtSend: job.freeMechanicsAtSend,
    workRequested: job.workRequested,
    sentAt: job.sentAt.toISOString(),
    expectedAt: job.expectedAt.toISOString(),
    sentByUserId: job.sentByUserId,
    sentByName: job.sentByName,
    moneyVisible,
    authorizedAmount: moneyVisible ? money(job.authorizedAmount) : null,
    finalCost: moneyVisible ? money(job.finalCost) : null,
    returnedAt: iso(job.returnedAt),
    inspectionNote: job.inspectionNote,
    closedByUserId: job.closedByUserId,
    closedByName: job.closedByName,
    closeSubmittedAt: iso(job.closeSubmittedAt),
    approvalRule: job.approvalRule,
    approvedByName: job.approvedByName,
    approvedAt: iso(job.approvedAt),
    returnedCount: job.returnedCount,
    lastReturnReason: job.lastReturnReason,
    endedAt: iso(job.endedAt),
    endReason: job.endReason,
  };
}

export type JobView = ReturnType<typeof presentJob>;

// ── Errors (0002 AC-31) ─────────────────────────────────────────────────────

export const badOutsource = (message: string) =>
  new BadRequestException({ statusCode: 400, message });

export const jobOpen = () =>
  new ConflictException({
    statusCode: 409,
    code: 'JOB_OPEN',
    message: 'This ticket already has an open outside shop job.',
  });

export const shopNotListed = () =>
  new ConflictException({
    statusCode: 409,
    code: 'SHOP_NOT_LISTED',
    message: 'This shop is no longer listed in VMMS. Pick another.',
  });

export const wrongStatus = (status: RepairStatus, action: string) =>
  new UnprocessableEntityException({
    statusCode: 422,
    code: 'WRONG_STATUS',
    message: `A ${STATUS_LABELS[status]} ticket can't be ${action}.`,
  });

export const amountNeedsMoneyRight = () =>
  new ForbiddenException({
    statusCode: 403,
    message: "You can't set an authorized amount on a shop job.",
  });
