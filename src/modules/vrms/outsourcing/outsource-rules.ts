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
import { issueText } from '../ticket-inputs';
import { isFinished, STATUS_LABELS } from '../ticket-statuses';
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
    .map((issue, i) => `Issue ${i + 1}: ${issueText(issue.description.trim())}`)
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

export type ApprovalRule = 'THRESHOLD' | 'OVER_AUTHORIZED' | 'BOTH';

/** 0004 AC-41: the two settings behind the approval rule, read at submit time. */
export type ApprovalPolicy = {
  /** outsource.approvalThreshold, PHP: a final cost at least this needs approval (0: always). */
  threshold: number;
  /** outsource.overAuthorizedPercent: more than this share over the authorized amount needs approval. */
  overAuthorizedPercent: number;
};

/**
 * 0004 AC-41: whether a close needs approval, and why. The web preview (0003 AC-34) mirrors it in
 * features/repair/lib/outsource.ts. Compared in cents, so 10% over 10,000.00 is exactly 11,000.00.
 */
export function approvalRuleFor(
  finalCost: number,
  authorizedAmount: number | null,
  policy: ApprovalPolicy,
): ApprovalRule | null {
  const cents = Math.round(finalCost * 100);
  const threshold = cents >= Math.round(policy.threshold * 100);
  const over =
    authorizedAmount != null &&
    cents * 100 >
      Math.round(authorizedAmount * 100) * (100 + policy.overAuthorizedPercent);
  if (threshold && over) return 'BOTH';
  if (threshold) return 'THRESHOLD';
  if (over) return 'OVER_AUTHORIZED';
  return null;
}

/**
 * 0003 AC-39: whether a shop job's final cost can be corrected on this ticket: it is finished,
 * an Admin unlocked it, and a shop job closed on it.
 */
export function shopCostCorrectable(
  ticket: { repairStatus: RepairStatus; isUnlocked: boolean },
  jobs: readonly Pick<OutsourcedJob, 'state'>[],
): boolean {
  return (
    isFinished(ticket.repairStatus) &&
    ticket.isUnlocked &&
    jobs.some((job) => job.state === OutsourcedJobState.CLOSED)
  );
}

/** 0003 AC-32: the return date, as a plain problem or null. */
export function returnDateProblem(
  returnedAt: Date,
  sentAt: Date,
  now: Date,
): string | null {
  if (returnedAt.getTime() < sentAt.getTime()) {
    return "The truck can't return before it was sent.";
  }
  if (returnedAt.getTime() > now.getTime() + CLOCK_SKEW_MS) {
    return "The return date can't be in the future.";
  }
  return null;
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
  /** 0003 AC-34: the approval settings for the close preview, shown with the money. */
  policy: ApprovalPolicy | null = null,
  /** 0004 AC-44: whether anyone but the closer can approve, for a job awaiting approval. */
  otherApprovers: number | null = null,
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
    approvalPolicy: moneyVisible ? policy : null,
    // 0004 AC-42 and AC-43: what the panel offers this caller
    canApprove:
      job.state === OutsourcedJobState.AWAITING_APPROVAL &&
      ability.can('ticket.outsource.approve', 'Permission'),
    noOtherApprover:
      job.state === OutsourcedJobState.AWAITING_APPROVAL &&
      otherApprovers === 0,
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
    message: 'This shop is no longer listed in VMMMS. Pick another.',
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

export const alreadyDecided = () =>
  new ConflictException({
    statusCode: 409,
    code: 'ALREADY_DECIDED',
    message: 'Someone already decided this.',
  });

export const selfApproval = () =>
  new ForbiddenException({
    statusCode: 403,
    code: 'SELF_APPROVAL',
    message: 'You recorded this close, so someone else must approve it.',
  });

export const shopCostLocked = () =>
  badOutsource(
    'The outside shop cost can only be corrected after the shop job closed, while the ticket is unlocked.',
  );

/**
 * 0004 AC-41: a correction never gets around the approval a close would have needed. 422, not 403:
 * the web shows one fixed text for every 403, and this one has to say what to do.
 */
export const correctionNeedsApprover = () =>
  new UnprocessableEntityException({
    statusCode: 422,
    code: 'APPROVAL_NEEDED',
    message:
      'This shop cost needs approval, so someone who can approve outside shop costs must correct it.',
  });

export const correctionSelfApproval = () =>
  new UnprocessableEntityException({
    statusCode: 422,
    code: 'SELF_APPROVAL',
    message:
      'This shop cost needs approval and you closed the shop job, so someone else must correct it.',
  });

export const jobNotAtShop = () =>
  new UnprocessableEntityException({
    statusCode: 422,
    code: 'WRONG_JOB_STATE',
    message: 'This shop job is no longer at the shop. Reload and try again.',
  });

export const noOpenJob = () =>
  new UnprocessableEntityException({
    statusCode: 422,
    code: 'NO_OPEN_JOB',
    message: 'This ticket has no shop job at the shop.',
  });
