import { subject } from '@casl/ability';
import {
  HoldDecision,
  HoldEndCause,
  Prisma,
  RepairStatus,
  type RepairTicket,
  type TicketHold,
} from '@prisma/client';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { holdLate } from '../is-late';
import { isFinished } from '../ticket-statuses';

// Spec 0049: what the ticket responses say about holds (the API section; AC-17, AC-18, AC-20)

/** The open hold every ticket row loads (`ticketInclude.holds`). */
export const openHoldInclude = {
  where: { endedAt: null },
  take: 1,
  select: {
    id: true,
    reasonName: true,
    note: true,
    expectedAt: true,
    decision: true,
    requestedByUserId: true,
    requestedByName: true,
    startedAt: true,
    reason: { select: { code: true } },
    parts: {
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        quantity: true,
        supplier: true,
        partId: true,
      },
    },
  },
} satisfies Prisma.RepairTicket$holdsArgs;

type OpenHold = Prisma.TicketHoldGetPayload<{
  select: (typeof openHoldInclude)['select'];
}>;

type HeldTicket = {
  repairStatus: RepairStatus;
  holds?: readonly OpenHold[];
};

/** The open hold of a loaded ticket, if it is On hold. */
export function openHoldOf(ticket: HeldTicket): OpenHold | null {
  if (ticket.repairStatus !== RepairStatus.ON_HOLD) return null;
  return ticket.holds?.[0] ?? null;
}

/**
 * AC-20: the On hold list's order, late first (AC-14), then the oldest hold, then the ticket id
 * so pages never repeat a row.
 */
export function sortOnHold<
  T extends HeldTicket & { id: string; statusChangedAt: Date },
>(tickets: readonly T[], now: Date): T[] {
  const startOf = (t: T) =>
    (openHoldOf(t)?.startedAt ?? t.statusChangedAt).getTime();
  return [...tickets].sort((a, b) => {
    const late = Number(holdLate(b, now)) - Number(holdLate(a, now));
    if (late !== 0) return late;
    const start = startOf(a) - startOf(b);
    if (start !== 0) return start;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/** AC-20: list rows carry the hold's short form. */
export function listHoldView(ticket: HeldTicket, now: Date) {
  const hold = openHoldOf(ticket);
  if (!hold) return null;
  return {
    reasonName: hold.reasonName,
    startedAt: hold.startedAt.toISOString(),
    expectedAt: hold.expectedAt.toISOString(),
    decision: hold.decision,
    late: holdLate(ticket, now),
  };
}

/**
 * AC-5 and AC-10: who may resume a hold or change its date. An assigned caller with ticket.work,
 * or an approver on the ticket's garage. The service checks the same.
 */
export function mayHold(
  ticket: RepairTicket & {
    assignments: { mechanic: { authUserId: string | null } }[];
  },
  userId: string | null,
  ability: AppAbility,
): boolean {
  const target = subject('RepairTicket', ticket);
  if (ability.can('approveHold', target)) return true;
  return (
    userId !== null &&
    ticket.assignments.some((a) => a.mechanic.authUserId === userId) &&
    ability.can('work', target)
  );
}

/** AC-9: an approver on this garage, someone else's hold, undecided. */
export function mayDecide(
  ticket: RepairTicket,
  hold: Pick<TicketHold, 'decision' | 'requestedByUserId'>,
  ability: AppAbility,
): boolean {
  return (
    hold.decision === HoldDecision.PENDING &&
    ability.can('approveHold', subject('RepairTicket', ticket)) &&
    ability.can('decide', subject('TicketHold', hold as TicketHold))
  );
}

/** The single ticket response's `hold` (the open one). */
export function detailHoldView(
  ticket: RepairTicket & {
    holds?: readonly OpenHold[];
    assignments: { mechanic: { authUserId: string | null } }[];
  },
  userId: string | null,
  ability: AppAbility,
  now: Date,
) {
  const hold = openHoldOf(ticket);
  if (!hold) return null;
  const may = mayHold(ticket, userId, ability);
  return {
    id: hold.id,
    reasonCode: hold.reason.code,
    reasonName: hold.reasonName,
    note: hold.note,
    expectedAt: hold.expectedAt.toISOString(),
    decision: hold.decision,
    requestedByName: hold.requestedByName,
    startedAt: hold.startedAt.toISOString(),
    late: holdLate(ticket, now),
    parts: hold.parts,
    canConfirm: mayDecide(ticket, hold, ability),
    canResume: may,
    canChangeDate: may,
  };
}

/** AC-18: only these ends leave lines to add; a rejected or cancelled hold never does. */
export const PARTS_OFFERED_ENDS: HoldEndCause[] = [
  HoldEndCause.RESUMED,
  HoldEndCause.OUTSOURCED,
  HoldEndCause.OVERRIDE,
];

/** AC-18: the hold part lines still waiting to be added to the costs. */
export function partsToAddWhere(
  ticketId: string,
): Prisma.TicketHoldPartWhereInput {
  return {
    addedAt: null,
    dismissedAt: null,
    hold: {
      repairTicketId: ticketId,
      endCause: { in: PARTS_OFFERED_ENDS },
      decision: { not: HoldDecision.REJECTED },
    },
  };
}

/**
 * The open statuses the costs save accepts; a finished ticket needs an unlock instead. In
 * progress is in, so parts and labour can be recorded while the work goes on.
 */
export const COST_SAVE_STATUSES: readonly RepairStatus[] = [
  RepairStatus.IN_PROGRESS,
  RepairStatus.FOR_VERIFICATION,
  RepairStatus.OUTSOURCED,
  RepairStatus.PENDING_APPROVAL,
];

/** The refusal of a cost save on a status outside the rules. */
export const COSTS_STATUS_REFUSAL =
  'Cost encoding is only available while the ticket is in progress, from "For Verification" on, or while it is at an outside shop.';

/**
 * AC-18: whether the costs save would take this ticket now (the existing parts edit rules: in
 * progress, For verification, at a shop, or finished and unlocked). A lump sum ticket has no
 * lines to add to.
 */
export function costsEditable(ticket: {
  repairStatus: RepairStatus;
  isUnlocked: boolean;
  isLumpSum: boolean;
}): boolean {
  if (ticket.isLumpSum) return false;
  if (isFinished(ticket.repairStatus)) return ticket.isUnlocked;
  return COST_SAVE_STATUSES.includes(ticket.repairStatus);
}
