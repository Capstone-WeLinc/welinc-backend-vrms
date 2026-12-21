import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { widestRole } from '../../auth/permissions/widest-role';
import { DOCUMENT_KINDS } from '../attachments/attachment-kinds';

// Spec 0003 and spec 0010. One audit row per event: who did it, the action, its field changes as a
// JSON list, and an optional note. Pure helpers, so the shapes test without a database.

/** One changed field. Values are raw strings ("IN_PROGRESS", "1200.00", "true") or null. */
export type AuditChange = {
  field: string;
  before: string | null;
  after: string | null;
  /** Spec 0039, AC-6: on a status change, the phone's tap time the move counts from. */
  effectiveAt?: string;
};

export const AUDIT_ACTIONS = [
  'CREATED',
  'STATUS_CHANGE',
  'COST_UPDATE',
  'UNLOCK',
  'GARAGE_CHANGE',
  'KNOWLEDGE_LINK',
  'MECHANIC_UNASSIGNED',
  'MECHANIC_ASSIGNED',
  'ATTACHMENT_ADDED',
  'ATTACHMENT_REMOVED',
  'ATTACHMENT_MOVED',
  'TICKET_EDITED',
  'ISSUE_ADDED',
  'ISSUE_EDITED',
  'ISSUE_REMOVED',
  // Spec 0021
  'LOCKED',
  'STEP_CHECKED',
  'STEP_UNCHECKED',
  // Spec 0023
  'STEP_ADDED',
  'STEP_REMOVED',
  'STEP_EDITED',
  'STEP_MOVED',
  // Spec 0039, AC-17: the shift end or overtime limit ended a clock
  'TIME_AUTO_STOPPED',
  // AC-27: a chief or admin fixed someone's time
  'TIME_STOPPED',
  'TIME_CORRECTED',
  'TIME_ADDED',
  'TIME_REMOVED',
  // Spec 0029
  'REFERRAL_OPENED_TICKET',
  'REFERRAL_ADDED',
  'REFERRAL_REJECTED',
  // Spec 0052, AC-24: photos from the VMMS inspection put on the ticket
  'REFERRAL_PHOTOS_ADDED',
  'DELIVERY_RETRIED',
  'DELIVERY_DISMISSED',
  'EXPEDITE_REQUESTED',
  'EXPEDITE_ACCEPTED',
  'EXPEDITE_DECLINED',
  // Spec 0029 (child 0005), AC-28: a beyond repair close and VMMS's answer
  'RETIREMENT_REQUESTED',
  'RETIREMENT_APPROVED',
  'RETIREMENT_DECLINED',
  // Spec 0033: written by the Admin status override (statusOverrideEvent)
  'STATUS_OVERRIDE',
  // Spec 0052, AC-45: a driver row added or reactivated by saving the new ticket
  'DRIVER_ADDED',
  // Spec 0034: transfer requests (transfer-requests.service.ts and closeWaitingTransfer)
  'TRANSFER_REQUESTED',
  'TRANSFER_APPROVED',
  'TRANSFER_DECLINED',
  'TRANSFER_CANCELLED',
  // Spec 0038, AC-5: outside shop jobs (outsourcing/), no amounts (those go in COST_UPDATE)
  'OUTSOURCE_SENT',
  'OUTSOURCE_CLOSE_SUBMITTED',
  'OUTSOURCE_APPROVED',
  'OUTSOURCE_RETURNED',
  'OUTSOURCE_BROUGHT_BACK',
  'JOB_ORDER_CREATED',
  // Spec 0035 child 0002: a verifier's check of one issue (issue-reviews.ts)
  'ISSUE_REVIEWED',
  // Spec 0042, AC-22: the verifier's pick of the tidy, edit or original of a fix note
  'FIX_NOTE_CHECKED',
  // Spec 0040: a mechanic's home garage set or cleared (about no ticket)
  'MECHANIC_GARAGE_CHANGED',
  // Spec 0046: the garages a person handles changed (about no ticket)
  'PERSON_GARAGES_CHANGED',
  // Spec 0041, AC-25: a report file left the system (about no ticket)
  'REPORT_EXPORTED',
  // Spec 0045, AC-15: the audit log's own CSV left the system (about no ticket). Not
  // REPORT_EXPORTED, which the Reports page offers again under Recent exports
  'AUDIT_EXPORTED',
  // Spec 0041, AC-30: saved reports (about no ticket)
  'SAVED_REPORT_CREATED',
  'SAVED_REPORT_UPDATED',
  'SAVED_REPORT_SHARED',
  'SAVED_REPORT_UNSHARED',
  'SAVED_REPORT_DELETED',
  // Spec 0041, AC-39: a subscription's send
  'REPORT_SENT',
  // Spec 0044, AC-34: a publish moved an untouched ticket copy to the new version
  'KNOWLEDGE_UPDATED',
  // Spec 0049, AC-26: holds (holds/ and the hold end in applyStatusMove)
  'HOLD_STARTED',
  'HOLD_CONFIRMED',
  'HOLD_REJECTED',
  'HOLD_ENDED',
  'HOLD_DATE_CHANGED',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** Spec 0021, AC-7: the seven categories, in the order the catalog returns them. */
export const AUDIT_CATEGORIES = [
  'STATUS',
  'ASSIGNMENT',
  'EDITS',
  'COSTS',
  'FILES',
  'CHECKLIST',
  'KNOWLEDGE',
  // Spec 0041, AC-26
  'REPORTS',
] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];

/** A Record over the union, so a new type without a category is a compile error. */
export const AUDIT_CATEGORY: Record<AuditAction, AuditCategory> = {
  KNOWLEDGE_UPDATED: 'KNOWLEDGE',
  CREATED: 'STATUS',
  REFERRAL_OPENED_TICKET: 'STATUS',
  // Spec 0029: decisions on VMMS's referrals, and on the messages VRMS sends, sit with the
  // ticket's status events (spec 0021 keeps its seven categories)
  REFERRAL_ADDED: 'STATUS',
  REFERRAL_REJECTED: 'STATUS',
  DELIVERY_RETRIED: 'STATUS',
  DELIVERY_DISMISSED: 'STATUS',
  // Child 0003: BMS's expedite requests and their answers, beside the referral decisions
  EXPEDITE_REQUESTED: 'STATUS',
  EXPEDITE_ACCEPTED: 'STATUS',
  EXPEDITE_DECLINED: 'STATUS',
  // Child 0005: the retirement request a beyond repair close sends, and VMMS's decision
  RETIREMENT_REQUESTED: 'STATUS',
  RETIREMENT_APPROVED: 'STATUS',
  RETIREMENT_DECLINED: 'STATUS',
  STATUS_CHANGE: 'STATUS',
  STATUS_OVERRIDE: 'STATUS',
  // Spec 0038, AC-5: the outside shop job's steps sit with the status events
  OUTSOURCE_SENT: 'STATUS',
  OUTSOURCE_CLOSE_SUBMITTED: 'STATUS',
  OUTSOURCE_APPROVED: 'STATUS',
  OUTSOURCE_RETURNED: 'STATUS',
  OUTSOURCE_BROUGHT_BACK: 'STATUS',
  JOB_ORDER_CREATED: 'STATUS',
  // Spec 0035 child 0002: the check of each issue sits beside the verify row it leads to
  ISSUE_REVIEWED: 'STATUS',
  FIX_NOTE_CHECKED: 'STATUS',
  UNLOCK: 'STATUS',
  LOCKED: 'STATUS',
  MECHANIC_ASSIGNED: 'ASSIGNMENT',
  MECHANIC_UNASSIGNED: 'ASSIGNMENT',
  MECHANIC_GARAGE_CHANGED: 'ASSIGNMENT',
  PERSON_GARAGES_CHANGED: 'ASSIGNMENT',
  TRANSFER_REQUESTED: 'ASSIGNMENT',
  TRANSFER_APPROVED: 'ASSIGNMENT',
  TRANSFER_DECLINED: 'ASSIGNMENT',
  TRANSFER_CANCELLED: 'ASSIGNMENT',
  TICKET_EDITED: 'EDITS',
  DRIVER_ADDED: 'EDITS',
  ISSUE_ADDED: 'EDITS',
  ISSUE_EDITED: 'EDITS',
  ISSUE_REMOVED: 'EDITS',
  GARAGE_CHANGE: 'EDITS',
  COST_UPDATE: 'COSTS',
  ATTACHMENT_ADDED: 'FILES',
  ATTACHMENT_REMOVED: 'FILES',
  ATTACHMENT_MOVED: 'FILES',
  REFERRAL_PHOTOS_ADDED: 'FILES',
  // Spec 0039, AC-27: time entry rows sit with the step ticks
  TIME_AUTO_STOPPED: 'CHECKLIST',
  TIME_STOPPED: 'CHECKLIST',
  TIME_CORRECTED: 'CHECKLIST',
  TIME_ADDED: 'CHECKLIST',
  TIME_REMOVED: 'CHECKLIST',
  STEP_CHECKED: 'CHECKLIST',
  STEP_UNCHECKED: 'CHECKLIST',
  STEP_ADDED: 'CHECKLIST',
  STEP_REMOVED: 'CHECKLIST',
  STEP_EDITED: 'CHECKLIST',
  STEP_MOVED: 'CHECKLIST',
  KNOWLEDGE_LINK: 'KNOWLEDGE',
  REPORT_EXPORTED: 'REPORTS',
  AUDIT_EXPORTED: 'REPORTS',
  SAVED_REPORT_CREATED: 'REPORTS',
  SAVED_REPORT_UPDATED: 'REPORTS',
  SAVED_REPORT_SHARED: 'REPORTS',
  SAVED_REPORT_UNSHARED: 'REPORTS',
  SAVED_REPORT_DELETED: 'REPORTS',
  REPORT_SENT: 'REPORTS',
  // Spec 0049, AC-26
  HOLD_STARTED: 'STATUS',
  HOLD_CONFIRMED: 'STATUS',
  HOLD_REJECTED: 'STATUS',
  HOLD_ENDED: 'STATUS',
  HOLD_DATE_CHANGED: 'STATUS',
};

/**
 * Spec 0045, AC-8: the "Worth checking" choice of the Change filter: overrides, unlocks and
 * removals. The filter expands it to these actions.
 */
export const WORTH_CHECKING: readonly AuditAction[] = [
  'STATUS_OVERRIDE',
  'UNLOCK',
  'ISSUE_REMOVED',
  'ATTACHMENT_REMOVED',
  'STEP_REMOVED',
  'TIME_REMOVED',
  'DELIVERY_DISMISSED',
  'RETIREMENT_REQUESTED',
];

/** The category of a stored action, or null for one outside the catalog (AC-8). */
export function categoryOf(action: string): AuditCategory | null {
  // Own keys only: a stored name like "constructor" must not find an inherited member
  return Object.hasOwn(AUDIT_CATEGORY, action)
    ? AUDIT_CATEGORY[action as AuditAction]
    : null;
}

/** Spec 0021, AC-11: each category with its types, in AC-7 order. */
export function auditCatalog(canViewCosts: boolean) {
  return AUDIT_CATEGORIES.filter((c) => canViewCosts || c !== 'COSTS').map(
    (category) => ({
      category,
      types: AUDIT_ACTIONS.filter((a) => AUDIT_CATEGORY[a] === category),
    }),
  );
}

/**
 * Spec 0021, AC-3b: rows one action writes are stamped in write order, 1 ms apart from its `now`,
 * so the timeline order never depends on random ids.
 */
export function stampedAt(now: Date, index: number): Date {
  return new Date(now.getTime() + index);
}

/** What a builder returns: the action, its changes and its note. */
export type AuditEventData = {
  action: AuditAction;
  changes: AuditChange[];
  note: string | null;
};

/** The caller as the token describes them, after the welinc-auth account check (spec 0009). */
export type Actor = {
  sub: string;
  email: string;
  name: string;
  roles: { role: string; system: string }[];
  system: string;
};

/** Spec 0029, AC-25: the system a row's change came from, when it was another system or VRMS itself. */
export type SystemName = 'VMMS' | 'BMS' | 'VRMS';
/** A stored system name as people read it. The stored value and the codes stay `VMMS`. */
export const systemLabel = (name: string) => (name === 'VMMS' ? 'VMMMS' : name);
export type SystemActor = {
  readonly kind: 'SYSTEM';
  readonly name?: SystemName;
};
/**
 * Suite spec 0012, AC-24: a change nobody made by hand (the directory feed unassigning a person
 * who left). Its rows have no actor id, name or email, and the role `SYSTEM`. A row from another
 * system carries that system's name (spec 0029, AC-25).
 */
export const SYSTEM_ACTOR: SystemActor = { kind: 'SYSTEM' };
/** A system actor that names its system (AC-25): `actorName` is the system's name. */
export const systemActor = (name: SystemName): SystemActor => ({
  kind: 'SYSTEM',
  name,
});
/** Who an audit row names: a signed in person, or the system. */
export type RowActor = Actor | SystemActor;

export function isSystemActor(actor: RowActor): actor is SystemActor {
  return 'kind' in actor && actor.kind === 'SYSTEM';
}

export type ActorFields = {
  actorUserId: string | null;
  actorName: string | null;
  actorEmail: string | null;
  actorRole: string | null;
};

/** A "who" name: the account name, else the email, cut to 100 characters (spec 0010, Value sourcing). */
export function whoName(user: Pick<Actor, 'name' | 'email'>) {
  return (user.name?.trim() || user.email).slice(0, 100);
}

/** The actor columns, copied from the verified token, never from a request body. */
export function actorFields(user: RowActor): ActorFields {
  if (isSystemActor(user)) {
    return {
      actorUserId: null,
      actorName: user.name ?? null,
      actorEmail: null,
      actorRole: 'SYSTEM',
    };
  }
  const held = user.roles
    .filter((r) => r.system === user.system)
    .map((r) => r.role);
  return {
    actorUserId: user.sub,
    actorName: whoName(user),
    actorEmail: user.email,
    // Suite spec 0018 child 0002, AC-34: the role with the most allowed keys
    actorRole: widestRole(held),
  };
}

/** The columns of one audit row: actor, event and the shared `now` (AC-10). */
export function auditData(user: RowActor, event: AuditEventData, now: Date) {
  return {
    ...actorFields(user),
    action: event.action,
    changes: event.changes as Prisma.InputJsonValue,
    note: event.note,
    createdAt: now,
  };
}

// ── Event builders (the Audit events table in spec 0010) ────────────────────────

/** Spec 0041, AC-25: what was exported, with which filters, and how it ended. */
export function reportExportedEvent(facts: {
  report: string;
  format: string;
  filters: string;
  columns: string;
  rows: number | null;
  fileName: string;
  outcome: string;
  query: string; // AC-45: to run it again; the Audit logs page leaves it out
  savedReportId?: string;
  savedReportName?: string;
}): AuditEventData {
  return {
    action: 'REPORT_EXPORTED',
    changes: Object.entries(facts).map(([field, value]) => ({
      field,
      before: null,
      after: value === null ? null : String(value),
    })),
    note: null,
  };
}

/**
 * Spec 0045, AC-15: one attempt to export the audit log. `filters` names people by count, never
 * by name: an erasure rewrites a name only when it is the whole value (suite spec 0012).
 */
export function auditExportedEvent(facts: {
  filters: string;
  rows: number | null;
  fileName: string;
  outcome: string;
}): AuditEventData {
  return {
    action: 'AUDIT_EXPORTED',
    changes: Object.entries(facts).map(([field, value]) => ({
      field,
      before: null,
      after: value === null ? null : String(value),
    })),
    note: null,
  };
}

/** Spec 0041, AC-39: one send of one subscription. */
export function reportSentEvent(facts: {
  report: string;
  savedReportId: string | null;
  frequency: string;
  period: string;
  rows: number | null;
  recipients: number;
  outcome: string;
}): AuditEventData {
  return {
    action: 'REPORT_SENT',
    changes: Object.entries(facts).map(([field, value]) => ({
      field,
      before: null,
      after: value === null ? null : String(value),
    })),
    note: null,
  };
}

/**
 * Spec 0041, AC-30: which saved report, and for an update the fields that changed. The report's
 * id, name and base report are always named.
 */
export function savedReportEvent(
  action: Extract<AuditAction, `SAVED_REPORT_${string}`>,
  saved: { id: string; name: string; reportKey: string },
  changed: AuditChange[] = [],
): AuditEventData {
  const fact = (field: string, value: string) => ({
    field,
    before: null,
    after: value,
  });
  return {
    action,
    changes: [
      fact('savedReportId', saved.id),
      fact('savedReportName', saved.name),
      fact('report', saved.reportKey),
      ...changed,
    ],
    note: null,
  };
}

/**
 * Spec 0040, AC-4: who was moved and between which garages. The name sits in `changes`, not the
 * note, so an erasure rewrites it (suite spec 0012).
 */
export function mechanicGarageEvent(
  mechanicName: string,
  before: string | null,
  after: string | null,
): AuditEventData {
  return {
    action: 'MECHANIC_GARAGE_CHANGED',
    changes: [
      { field: 'mechanic', before: mechanicName, after: mechanicName },
      { field: 'mechanicGarage', before, after },
    ],
    note: null,
  };
}

/**
 * Spec 0046, AC-10: whose garages were changed, and the joined garage names before and after.
 * Spec 0045: `personGarageIds` holds the same garages as ids joined by commas. It is never
 * shown; it lets the Audit log match a row to a garage that is renamed later.
 */
export function personGaragesEvent(
  personName: string,
  before: readonly { id: string; name: string }[],
  after: readonly { id: string; name: string }[],
): AuditEventData {
  const joined = (garages: readonly { id: string; name: string }[]) => ({
    names: garages.length > 0 ? garages.map((g) => g.name).join(', ') : null,
    ids: garages.length > 0 ? garages.map((g) => g.id).join(',') : null,
  });
  const was = joined(before);
  const now = joined(after);
  return {
    action: 'PERSON_GARAGES_CHANGED',
    changes: [
      { field: 'person', before: personName, after: personName },
      { field: 'personGarages', before: was.names, after: now.names },
      { field: 'personGarageIds', before: was.ids, after: now.ids },
    ],
    note: null,
  };
}

export function createdEvent(): AuditEventData {
  return { action: 'CREATED', changes: [], note: null };
}

/** Spec 0029, AC-8: the ticket was opened from a VMMS referral (its work order number). */
export function referralOpenedEvent(workOrderNumber: string): AuditEventData {
  return {
    action: 'REFERRAL_OPENED_TICKET',
    changes: [{ field: 'referral', before: null, after: workOrderNumber }],
    note: null,
  };
}

/**
 * Spec 0052, AC-45: the new ticket added (or reactivated) a driver row. `fromBmsTrip` is the
 * BMS booking number the form sent with the driver, used only for this note.
 */
export function driverAddedEvent(
  driver: { name: string; licenseNumber: string },
  fromBmsTrip?: string,
): AuditEventData {
  const who = `${driver.name} (${driver.licenseNumber})`;
  return {
    action: 'DRIVER_ADDED',
    changes: [{ field: 'driver', before: null, after: who }],
    note: `Driver ${who} added${fromBmsTrip ? `, from BMS trip ${fromBmsTrip}` : ''}`,
  };
}

/** Spec 0029, AC-9: a VMMS referral added to the truck's open ticket. */
export function referralAddedEvent(workOrderNumber: string): AuditEventData {
  return {
    action: 'REFERRAL_ADDED',
    changes: [{ field: 'referral', before: null, after: workOrderNumber }],
    note: null,
  };
}

/** Spec 0052, AC-24: how many photos came from which VMMS work order. */
export function referralPhotosAddedEvent(
  count: number,
  workOrderNumber: string,
): AuditEventData {
  return {
    action: 'REFERRAL_PHOTOS_ADDED',
    changes: [
      { field: 'photos', before: null, after: String(count) },
      { field: 'referral', before: null, after: workOrderNumber },
    ],
    note: null,
  };
}

/** Spec 0029, AC-10: a VMMS referral sent back; it belongs to no ticket. */
export function referralRejectedEvent(
  workOrderNumber: string,
  reason: string,
): AuditEventData {
  return {
    action: 'REFERRAL_REJECTED',
    changes: [{ field: 'referral', before: 'WAITING', after: workOrderNumber }],
    note: reason,
  };
}

/** Spec 0029, AC-22: a person retried or dismissed a failed message to VMMS or BMS. */
export function deliveryEvent(
  action: 'DELIVERY_RETRIED' | 'DELIVERY_DISMISSED',
  delivery: { kind: string; target: string },
  note: string | null,
): AuditEventData {
  return {
    action,
    changes: [
      {
        field: 'delivery',
        before: null,
        after: `${delivery.target} ${delivery.kind}`,
      },
      ...(action === 'DELIVERY_DISMISSED' &&
      delivery.kind === 'RETIREMENT_REQUEST'
        ? [{ field: 'retirement', before: 'WAITING', after: 'CANCELLED' }]
        : []),
    ],
    note,
  };
}

/** Spec 0029 (child 0003), AC-18: BMS asked to hurry the repair for one Job Order. */
export function expediteRequestedEvent(
  jobOrderNumber: string,
  reason: string,
): AuditEventData {
  return {
    action: 'EXPEDITE_REQUESTED',
    changes: [{ field: 'expedite', before: null, after: jobOrderNumber }],
    note: reason,
  };
}

/** Spec 0029 (child 0005), AC-28: closed as beyond repair, so VMMS is asked to retire the truck. */
export function retirementRequestedEvent(reason: string): AuditEventData {
  return {
    action: 'RETIREMENT_REQUESTED',
    changes: [{ field: 'retirement', before: null, after: 'WAITING' }],
    note: reason,
  };
}

/**
 * AC-28: VMMS's answer. Approved retires the truck; declined (with VMMS's reason) opens a new
 * ticket, named in the change.
 */
export function retirementDecidedEvent(
  decision: 'APPROVED' | 'DECLINED',
  reason: string | null,
  newTicketNumber: string | null,
): AuditEventData {
  return {
    action:
      decision === 'APPROVED' ? 'RETIREMENT_APPROVED' : 'RETIREMENT_DECLINED',
    changes: [
      { field: 'retirement', before: 'WAITING', after: decision },
      ...(newTicketNumber
        ? [{ field: 'followUpTicket', before: null, after: newTicketNumber }]
        : []),
    ],
    note: reason,
  };
}

/**
 * AC-19: a BMS expedite request answered: accepted (the new priority), declined by a person
 * with a reason, or declined by VRMS when the ticket closed or was cancelled.
 */
export function expediteDecidedEvent(
  decision: 'ACCEPTED' | 'DECLINED',
  jobOrderNumber: string,
  note: string | null,
): AuditEventData {
  return {
    action: decision === 'ACCEPTED' ? 'EXPEDITE_ACCEPTED' : 'EXPEDITE_DECLINED',
    changes: [{ field: 'expedite', before: 'WAITING', after: jobOrderNumber }],
    note,
  };
}

/**
 * Child 0003: the due date changed (written only by setDueAt). A TICKET_EDITED row with one
 * `dueAt` line, the dates as ISO strings, and the change reason as the note (null on create with
 * a custom due date, spec 0048 AC-23).
 */
export function dueDateEvent(
  before: Date | null,
  after: Date | null,
  reason: string | null,
): AuditEventData {
  return {
    action: 'TICKET_EDITED',
    changes: [
      {
        field: 'dueAt',
        before: before?.toISOString() ?? null,
        after: after?.toISOString() ?? null,
      },
    ],
    note: reason,
  };
}

/** The note is the cancel reason on a move to CANCELLED, else the optional remarks. */
export function statusEvent(
  from: string,
  to: string,
  note?: string | null,
): AuditEventData {
  return {
    action: 'STATUS_CHANGE',
    changes: [{ field: 'repairStatus', before: from, after: to }],
    note: note?.trim() || null,
  };
}

/** Spec 0033, AC-4: an Admin override, the reason as its note. Never a STATUS_CHANGE row. */
export function statusOverrideEvent(
  from: string,
  to: string,
  reason: string,
): AuditEventData {
  return {
    action: 'STATUS_OVERRIDE',
    changes: [{ field: 'repairStatus', before: from, after: to }],
    note: reason.trim(),
  };
}

export type CostValues = {
  partsCost: number | null;
  laborCost: number | null;
  /** Spec 0038, AC-5: the sum of the ticket's closed shop jobs. */
  outsourcedCost: number | null;
  totalCost: number | null;
  isLumpSum: boolean;
};

function money(value: number | null) {
  return value == null ? null : value.toFixed(2);
}

/** A ticket's stored costs, as the cost event compares them. */
export function storedCosts(ticket: {
  partsCost: unknown;
  laborCost: unknown;
  outsourcedCost: unknown;
  totalCost: unknown;
  isLumpSum: boolean;
}): CostValues {
  const num = (v: unknown) => (v == null ? null : Number(v));
  return {
    partsCost: num(ticket.partsCost),
    laborCost: num(ticket.laborCost),
    outsourcedCost: num(ticket.outsourcedCost),
    totalCost: num(ticket.totalCost),
    isLumpSum: ticket.isLumpSum,
  };
}

/**
 * One row for the whole save, with every cost field that changed. The note is the unlock reason
 * when the save relocks an unlocked ticket (spec 0021, AC-1).
 */
export function costEvent(
  before: CostValues,
  after: CostValues,
  note: string | null = null,
): AuditEventData {
  const pairs: [keyof CostValues, string | null, string | null][] = [
    ['partsCost', money(before.partsCost), money(after.partsCost)],
    ['laborCost', money(before.laborCost), money(after.laborCost)],
    [
      'outsourcedCost',
      money(before.outsourcedCost),
      money(after.outsourcedCost),
    ],
    ['totalCost', money(before.totalCost), money(after.totalCost)],
    ['isLumpSum', String(before.isLumpSum), String(after.isLumpSum)],
  ];
  return {
    action: 'COST_UPDATE',
    changes: pairs
      .filter(([, b, a]) => b !== a)
      .map(([field, b, a]) => ({ field, before: b, after: a })),
    note,
  };
}

export function unlockEvent(reason: string): AuditEventData {
  return {
    action: 'UNLOCK',
    changes: [{ field: 'isUnlocked', before: 'false', after: 'true' }],
    note: reason.trim(),
  };
}

/** Spec 0021, AC-3: a relocking save closed an unlocked ticket again. */
export function lockedEvent(): AuditEventData {
  return {
    action: 'LOCKED',
    changes: [{ field: 'isUnlocked', before: 'true', after: 'false' }],
    note: null,
  };
}

export type ClosedTicketText = {
  remarks: string | null;
  cancellationReason: string | null;
};

/**
 * Spec 0021, AC-2: the TICKET_EDITED row for remarks and the cancel reason on an unlocked closed
 * ticket, listing only the fields that changed. `after` holds the trimmed sent value, or the
 * stored one when nothing (or only blank text) was sent. Null when nothing changed.
 */
export function closedTicketTextEvent(
  before: ClosedTicketText,
  after: ClosedTicketText,
  note: string | null,
): AuditEventData | null {
  const pairs: [keyof ClosedTicketText, string | null, string | null][] = [
    ['remarks', before.remarks, after.remarks],
    ['cancellationReason', before.cancellationReason, after.cancellationReason],
  ];
  const changes = pairs
    .filter(([, b, a]) => b !== a)
    .map(([field, b, a]) => ({ field, before: b, after: a }));
  return changes.length > 0 ? { action: 'TICKET_EDITED', changes, note } : null;
}

/**
 * Spec 0021, AC-4: a checklist step ticked or unticked. The step reads "2. Check brake fluid";
 * the issue and step ids ride as extras.
 */
export function stepTickEvent(
  checked: boolean,
  step: { id: string; position: number; text: string },
  issueId: string,
): AuditEventData {
  return {
    action: checked ? 'STEP_CHECKED' : 'STEP_UNCHECKED',
    changes: [
      {
        field: 'checked',
        before: String(!checked),
        after: String(checked),
      },
      { field: 'step', before: null, after: `${step.position}. ${step.text}` },
      { field: 'issueId', before: null, after: issueId },
      { field: 'stepId', before: null, after: step.id },
    ],
    note: null,
  };
}

/**
 * Spec 0035 child 0002: a verifier marked one issue Good or Not fixed, or cleared the mark (after
 * null). The note rides beside it; the issue id is an extra, as on KNOWLEDGE_LINK.
 */
export function issueReviewEvent(
  issueId: string,
  before: { mark: string | null; note: string | null },
  after: { mark: string | null; note: string | null },
): AuditEventData {
  const changes: AuditEventData['changes'] = [
    { field: 'reviewMark', before: before.mark, after: after.mark },
  ];
  if (before.note !== after.note) {
    changes.push({
      field: 'reviewNote',
      before: before.note,
      after: after.note,
    });
  }
  changes.push({ field: 'issueId', before: null, after: issueId });
  return { action: 'ISSUE_REVIEWED', changes, note: null };
}

/** Spec 0042, AC-22: the "What fixed it" text checked for one issue, and how (USED, EDITED or ORIGINAL_KEPT). */
export function fixNoteCheckedEvent(
  issueId: string,
  before: string | null,
  after: string,
  how: string,
): AuditEventData {
  return {
    action: 'FIX_NOTE_CHECKED',
    changes: [
      { field: 'fixNoteChecked', before, after },
      { field: 'fixNoteChoice', before: null, after: how },
      { field: 'issueId', before: null, after: issueId },
    ],
    note: null,
  };
}

/** Garage names before and after. */
export function garageEvent(
  from: string | null,
  to: string | null,
  /** Spec 0046, AC-18: a move to another garage carries its reason. */
  note: string | null = null,
): AuditEventData {
  return {
    action: 'GARAGE_CHANGE',
    changes: [{ field: 'garage', before: from, after: to }],
    note,
  };
}

/** Entry names before and after (null is none), plus the issue it applies to. */
export function knowledgeLinkEvent(
  issueId: string,
  from: string | null,
  to: string | null,
): AuditEventData {
  return {
    action: 'KNOWLEDGE_LINK',
    changes: [
      { field: 'knowledgeEntry', before: from, after: to },
      { field: 'issueId', before: null, after: issueId },
    ],
    note: null,
  };
}

/** Spec 0044, AC-34: written as System; the note names who published. */
export function knowledgeUpdatedEvent(
  issueId: string,
  entry: { name: string; version: number },
  from: number,
  publisher: { name?: string; email: string },
): AuditEventData {
  return {
    action: 'KNOWLEDGE_UPDATED',
    changes: [
      { field: 'knowledgeEntry', before: entry.name, after: entry.name },
      {
        field: 'knowledgeVersion',
        before: `v${from}`,
        after: `v${entry.version}`,
      },
      { field: 'issueId', before: null, after: issueId },
    ],
    note: `Guide updated to v${entry.version}, published by ${publisher.name || publisher.email}`,
  };
}

/** The note a release row carries for each reason; the one place these strings live. */
const RELEASE_NOTES = {
  DELETED: 'Account deleted',
  DEACTIVATED: 'Account deactivated',
  ROLE_REMOVED: 'VRMS role removed',
} as const;

export type LeaveReason = keyof typeof RELEASE_NOTES;

/** A mechanic's assignment ended because they left VRMS (spec 0011, AC-33). The note says why. */
export function mechanicUnassignedEvent(
  mechanicName: string,
  reason: LeaveReason,
  reopened = false,
): AuditEventData {
  return {
    action: 'MECHANIC_UNASSIGNED',
    changes: [
      { field: 'mechanic', before: mechanicName, after: null },
      ...(reopened
        ? [{ field: 'repairStatus', before: 'ASSIGNED', after: 'OPEN' }]
        : []),
    ],
    note: RELEASE_NOTES[reason],
  };
}

/** Suite spec 0013, AC-32: the reason back from a release row's note, null for any other note. */
export function leaveReasonOf(note: string | null): LeaveReason | null {
  const match = Object.entries(RELEASE_NOTES).find(([, text]) => text === note);
  return match ? (match[0] as LeaveReason) : null;
}

/**
 * Spec 0019, AC-12: one side of a mechanics save, the names removed (MECHANIC_UNASSIGNED) or
 * added (MECHANIC_ASSIGNED). A status move the save makes rides on the side that triggered it (M1
 * on the added row, M2 on the removed row, the spec 0016 pattern). The note is the reason on an
 * unlocked closed ticket.
 */
export function mechanicsChangedEvent(
  side: 'removed' | 'added',
  names: string[],
  move: { from: string; to: string } | null = null,
  note: string | null = null,
): AuditEventData {
  const added = side === 'added';
  return {
    action: added ? 'MECHANIC_ASSIGNED' : 'MECHANIC_UNASSIGNED',
    changes: [
      ...names.map((name) => ({
        field: 'mechanic',
        before: added ? null : name,
        after: added ? name : null,
      })),
      ...(move
        ? [{ field: 'repairStatus', before: move.from, after: move.to }]
        : []),
    ],
    note,
  };
}

// ── Transfer requests (spec 0034, AC-12) ────────────────────────────────────

/** Why a waiting request closed without a decision (AC-7, AC-8). */
export type TransferCancelCause =
  'WITHDRAWN' | 'STATUS_CHANGED' | 'REQUESTER_REMOVED';

/** A mechanic asked to hand off the ticket: the reason, the suggestion and the note. */
export function transferRequestedEvent(
  requesterName: string,
  reasonName: string,
  suggestedName: string | null,
  note: string | null,
): AuditEventData {
  return {
    action: 'TRANSFER_REQUESTED',
    changes: [
      { field: 'requester', before: null, after: requesterName },
      { field: 'transferReason', before: null, after: reasonName },
      ...(suggestedName
        ? [{ field: 'suggestedMechanic', before: null, after: suggestedName }]
        : []),
    ],
    note,
  };
}

/**
 * Approved: one row carrying the handoff as a single `mechanic` line (the requester before, the
 * replacement after, or null when others stay on the ticket), in place of the two usual rows.
 */
export function transferApprovedEvent(
  requesterName: string,
  replacementName: string | null,
): AuditEventData {
  return {
    action: 'TRANSFER_APPROVED',
    changes: [
      { field: 'mechanic', before: requesterName, after: replacementName },
    ],
    note: null,
  };
}

/** Rejected with a reason (shown as "Transfer rejected"). */
export function transferRejectedEvent(
  requesterName: string,
  reason: string,
): AuditEventData {
  return {
    action: 'TRANSFER_DECLINED',
    changes: [{ field: 'requester', before: requesterName, after: null }],
    note: reason,
  };
}

/** Closed without a decision: withdrawn by the requester, or by System when the ticket moved on. */
export function transferCancelledEvent(
  requesterName: string,
  cause: TransferCancelCause,
): AuditEventData {
  return {
    action: 'TRANSFER_CANCELLED',
    changes: [
      { field: 'requester', before: requesterName, after: null },
      { field: 'cancelCause', before: null, after: cause },
    ],
    note: null,
  };
}

/**
 * Spec 0019, AC-8: the details a ticket edit can change, as the audit row shows them. The driver
 * is "name (license)", the corporation its name, the rest their raw values.
 */
export type TicketDetailValues = {
  driver: string;
  odometer: number;
  priority: string;
  accountType: string | null;
  corporation: string | null;
};

/**
 * Spec 0019, AC-8: one row per details save, listing only the fields that changed. The note is the
 * reason on an unlocked closed ticket (AC-3).
 */
export function ticketEditedEvent(
  before: TicketDetailValues,
  after: TicketDetailValues,
  note?: string | null,
): AuditEventData {
  const pairs: [keyof TicketDetailValues, string | null, string | null][] = [
    ['driver', before.driver, after.driver],
    ['odometer', String(before.odometer), String(after.odometer)],
    ['priority', before.priority, after.priority],
    ['accountType', before.accountType, after.accountType],
    ['corporation', before.corporation, after.corporation],
  ];
  return {
    action: 'TICKET_EDITED',
    changes: pairs
      .filter(([, b, a]) => b !== a)
      .map(([field, b, a]) => ({ field, before: b, after: a })),
    note: note?.trim() || null,
  };
}

/** Spec 0019, AC-14: the stored description of the new issue, plus its id. */
export function issueAddedEvent(
  issueId: string,
  description: string,
  note: string | null = null,
): AuditEventData {
  return {
    action: 'ISSUE_ADDED',
    changes: [
      { field: 'issue', before: null, after: description },
      { field: 'issueId', before: null, after: issueId },
    ],
    note,
  };
}

/** Spec 0019, AC-15: the issue fields that changed (description, system, a cleared known fix). */
export function issueEditedEvent(
  issueId: string,
  changes: AuditChange[],
  note: string | null = null,
): AuditEventData {
  return {
    action: 'ISSUE_EDITED',
    changes: [...changes, { field: 'issueId', before: null, after: issueId }],
    note,
  };
}

/** Spec 0019, AC-16: what the removed issue said, so the record outlives the row. */
export function issueRemovedEvent(
  issue: {
    id: string;
    description: string;
    system: string | null;
    resolutionNote: string | null;
  },
  note: string | null = null,
): AuditEventData {
  return {
    action: 'ISSUE_REMOVED',
    changes: [
      { field: 'issue', before: issue.description, after: null },
      ...(issue.system
        ? [{ field: 'system', before: issue.system, after: null }]
        : []),
      ...(issue.resolutionNote
        ? [
            {
              field: 'resolutionNote',
              before: issue.resolutionNote,
              after: null,
            },
          ]
        : []),
      { field: 'issueId', before: null, after: issue.id },
    ],
    note,
  };
}

/** What an attachment event names: the file, its id and its kind (spec 0017, AC-18). */
export type AttachmentRef = {
  id: string;
  kind: string;
  kindLabel: string;
  fileName: string;
};

function attachmentChanges(file: AttachmentRef, added: boolean): AuditChange[] {
  const name = `${file.kindLabel}: ${file.fileName}`;
  return [
    {
      field: 'attachment',
      before: added ? null : name,
      after: added ? name : null,
    },
    // Extras ride in changes, the way KNOWLEDGE_LINK carries issueId
    { field: 'attachmentId', before: null, after: file.id },
    { field: 'kind', before: null, after: file.kind },
  ];
}

export function attachmentAddedEvent(file: AttachmentRef): AuditEventData {
  return {
    action: 'ATTACHMENT_ADDED',
    changes: attachmentChanges(file, true),
    note: null,
  };
}

export function attachmentRemovedEvent(file: AttachmentRef): AuditEventData {
  return {
    action: 'ATTACHMENT_REMOVED',
    changes: attachmentChanges(file, false),
    note: null,
  };
}

/**
 * Spec 0018, AC-9 and AC-18: a photo moved between Before and After. `kind` carries the move;
 * the file name with its group label and the id ride along like the add and remove events.
 */
export function attachmentMovedEvent(
  before: AttachmentRef,
  after: AttachmentRef,
): AuditEventData {
  return {
    action: 'ATTACHMENT_MOVED',
    changes: [
      { field: 'kind', before: before.kind, after: after.kind },
      {
        field: 'attachment',
        before: `${before.kindLabel}: ${before.fileName}`,
        after: `${after.kindLabel}: ${after.fileName}`,
      },
      { field: 'attachmentId', before: null, after: after.id },
    ],
    note: null,
  };
}

/**
 * Spec 0017, AC-16 and spec 0021, AC-12: the where fragment that hides document add and remove
 * events and COST_UPDATE rows from a caller without ticket.costs.view. Every reader that shows
 * rows to a person applies it. Null means nothing to hide.
 */
export function hiddenAuditEvents(
  canViewCosts: boolean,
): Prisma.AuditLogWhereInput | null {
  if (canViewCosts) return null;
  return {
    AND: [
      {
        NOT: {
          action: { in: ['ATTACHMENT_ADDED', 'ATTACHMENT_REMOVED'] },
          // jsonb containment (@>): matches a changes element with this field and value
          OR: DOCUMENT_KINDS.map((kind) => ({
            changes: { array_contains: [{ field: 'kind', after: kind }] },
          })),
        },
      },
      { action: { not: 'COST_UPDATE' } },
    ],
  };
}

/** Suite spec 0018 child 0002, AC-34: a role filter takes any VRMS role code, built in or custom. */
export const AUDIT_ROLE_RE = /^[A-Z][A-Z0-9_]{1,29}$/;

/**
 * Spec 0021, AC-9: the category and type filters. A row matches when its type is in `types`
 * or its category is in `categories`, expanded to one `action IN (...)` list. Null means no filter.
 */
export function auditKindFilter(
  categories: readonly AuditCategory[] = [],
  types: readonly AuditAction[] = [],
): Prisma.AuditLogWhereInput | null {
  if (categories.length === 0 && types.length === 0) return null;
  const actions = new Set<string>(types);
  for (const action of AUDIT_ACTIONS) {
    if (categories.includes(AUDIT_CATEGORY[action])) actions.add(action);
  }
  return { action: { in: [...actions] } };
}

// ── Reading: keyset cursor and the timeline item ────────────────────────────────

export type AuditActor = {
  id: string | null;
  name: string | null;
  email: string | null;
  role: string | null;
};

export type AuditEvent = {
  id: string;
  type: string;
  /** Spec 0021, AC-8: null for a stored action outside the catalog. */
  category: AuditCategory | null;
  at: string;
  actor: AuditActor | null;
  /** Null only for a row about no ticket: a referral rejection or its delivery (spec 0029). */
  ticket: { id: string; repairNumber: string } | null;
  changes: AuditChange[];
  note: string | null;
};

export type AuditRow = {
  id: string;
  action: string;
  actorUserId: string | null;
  actorName: string | null;
  actorEmail: string | null;
  actorRole: string | null;
  changes: Prisma.JsonValue;
  note: string | null;
  createdAt: Date;
  repairTicket: { id: string; repairNumber: string } | null;
};

export type AuditCursor = { createdAt: Date; id: string };

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function encodeCursor(row: { createdAt: Date; id: string }): string {
  return Buffer.from(
    `${row.createdAt.toISOString()}|${row.id}`,
    'utf8',
  ).toString('base64url');
}

export function decodeCursor(cursor: string): AuditCursor {
  const [iso, id, extra] = Buffer.from(cursor, 'base64url')
    .toString('utf8')
    .split('|');
  const createdAt = new Date(iso ?? '');
  if (
    extra !== undefined ||
    !id ||
    !UUID_RE.test(id) ||
    Number.isNaN(createdAt.getTime())
  ) {
    throw new BadRequestException('Invalid cursor');
  }
  return { createdAt, id };
}

/** Rows strictly older than the cursor, in (createdAt desc, id desc) order. */
export function olderThan(cursor: AuditCursor) {
  return {
    OR: [
      { createdAt: { lt: cursor.createdAt } },
      { createdAt: cursor.createdAt, id: { lt: cursor.id } },
    ],
  };
}

function asText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value);
  return value == null ? null : JSON.stringify(value);
}

/** The stored JSON list, read defensively: anything that isn't a change is skipped. */
export function readChanges(value: Prisma.JsonValue): AuditChange[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const { field, before, after } = item as Record<string, unknown>;
    if (typeof field !== 'string') return [];
    return [{ field, before: asText(before), after: asText(after) }];
  });
}

/** One STATUS_CHANGE or STATUS_OVERRIDE row, as lastRejectionFrom reads it. */
export type StatusRow = {
  /** Spec 0033, AC-8: absent reads as STATUS_CHANGE. */
  action?: string;
  changes: Prisma.JsonValue;
  note: string | null;
  actorName: string | null;
  actorEmail: string | null;
  createdAt: Date;
};

export type LastRejection = { remarks: string; byName: string; at: string };

/**
 * Spec 0014, AC-14: the Send back still in force. Rows come newest first (createdAt desc, id
 * desc). A move into For verification ends the scan with null (the work was resent); the first
 * For verification to In progress move is the rejection. Spec 0033, AC-8: an override is never a
 * send back and ends one, so any override row ends the scan with null too.
 */
export function lastRejectionFrom(rows: StatusRow[]): LastRejection | null {
  for (const row of rows) {
    if (row.action === 'STATUS_OVERRIDE') return null;
    const move = readChanges(row.changes).find(
      (c) => c.field === 'repairStatus',
    );
    if (!move) continue;
    if (move.after === 'FOR_VERIFICATION') return null;
    if (move.before === 'FOR_VERIFICATION' && move.after === 'IN_PROGRESS') {
      return {
        remarks: row.note ?? '',
        byName: row.actorName ?? row.actorEmail ?? '',
        at: row.createdAt.toISOString(),
      };
    }
  }
  return null;
}

/**
 * How many STATUS_CHANGE rows, newest first, the rejection and return scans read. Hold moves are
 * the only rows between a send and a return, so a short window is enough.
 */
export const REJECTION_SCAN_ROWS = 20;

/**
 * Spec 0018, AC-14: when the ticket was last returned to the mechanic (M6, For verification to
 * In progress), or null. Unlike lastRejectionFrom it does not stop at a resend, so the mark on
 * photos added after the return stays once the ticket is sent again. Rows come newest first.
 */
export function lastReturnAt(
  rows: Pick<StatusRow, 'changes' | 'createdAt'>[],
): Date | null {
  for (const row of rows) {
    const move = readChanges(row.changes).find(
      (c) => c.field === 'repairStatus',
    );
    if (move?.before === 'FOR_VERIFICATION' && move.after === 'IN_PROGRESS') {
      return row.createdAt;
    }
  }
  return null;
}

/** The actor is stored on the row itself: welinc-auth id, email, name and role at write time. */
export function toAuditEvent(row: AuditRow): AuditEvent {
  return {
    id: row.id,
    type: row.action,
    category: categoryOf(row.action),
    at: row.createdAt.toISOString(),
    // A row from another system has only a name ("BMS", spec 0029, AC-25); a plain system row has
    // none and reads without an actor
    actor:
      row.actorUserId ||
      row.actorEmail ||
      (row.actorRole === 'SYSTEM' && row.actorName)
        ? {
            id: row.actorUserId,
            name: row.actorName ? systemLabel(row.actorName) : row.actorEmail,
            email: row.actorEmail,
            role: row.actorRole,
          }
        : null,
    ticket: row.repairTicket
      ? { id: row.repairTicket.id, repairNumber: row.repairTicket.repairNumber }
      : null,
    changes: readChanges(row.changes),
    note: row.note,
  };
}

// ── Outside shop jobs (spec 0038, AC-5) ─────────────────────────────────────

export type OutsourceAction = Extract<
  AuditAction,
  | 'OUTSOURCE_SENT'
  | 'OUTSOURCE_CLOSE_SUBMITTED'
  | 'OUTSOURCE_APPROVED'
  | 'OUTSOURCE_RETURNED'
  | 'OUTSOURCE_BROUGHT_BACK'
  | 'JOB_ORDER_CREATED'
>;

/**
 * One outside shop step. When it moves the status it carries `repairStatus` before and after like
 * STATUS_CHANGE (it is passed to applyStatusMove as the move's audit); then the job's own fields,
 * in order: the shop, reason, dates, job order number and job id. Never an amount.
 */
export function outsourceEvent(
  action: OutsourceAction,
  status: { from: string; to: string } | null,
  fields: [field: string, value: string | null][],
  note: string | null = null,
): AuditEventData {
  return {
    action,
    changes: [
      ...(status
        ? [{ field: 'repairStatus', before: status.from, after: status.to }]
        : []),
      ...fields
        .filter(([, value]) => value != null)
        .map(([field, value]) => ({ field, before: null, after: value })),
    ],
    note: note?.trim() || null,
  };
}

/** Spec 0039, AC-17: whose clock stopped itself, and when. */
export function timeAutoStoppedEvent(
  mechanicName: string,
  endedAt: Date,
): AuditEventData {
  return {
    action: 'TIME_AUTO_STOPPED',
    changes: [
      { field: 'mechanic', before: null, after: mechanicName },
      { field: 'endedAt', before: null, after: endedAt.toISOString() },
    ],
    note: null,
  };
}

type TimeSpan = { startedAt: Date; endedAt: Date | null };

/**
 * Spec 0039, AC-27: whose time was fixed, the span before and after, and why. `before` null is an
 * added entry, `after` null a removed one.
 */
export function timeEvent(
  action: 'TIME_STOPPED' | 'TIME_CORRECTED' | 'TIME_ADDED' | 'TIME_REMOVED',
  mechanicName: string,
  before: TimeSpan | null,
  after: TimeSpan | null,
  reason: string,
): AuditEventData {
  const span = (field: 'startedAt' | 'endedAt'): AuditChange => ({
    field,
    before: before?.[field]?.toISOString() ?? null,
    after: after?.[field]?.toISOString() ?? null,
  });
  return {
    action,
    changes: [
      { field: 'mechanic', before: null, after: mechanicName },
      span('startedAt'),
      span('endedAt'),
    ],
    note: reason.trim(),
  };
}

// ── Spec 0049, AC-26: holds ──────────────────────────────────────────────────────

/** A hold part as one line: "2 × Brake pads (Auto Parts Co)". */
export function holdPartLine(part: {
  name: string;
  quantity: number;
  supplier?: string | null;
}): string {
  const supplier = part.supplier?.trim();
  return `${part.quantity} × ${part.name.trim()}${supplier ? ` (${supplier})` : ''}`;
}

/** Placed: the reason, the expected date, the parts and the decision; the hold note as its note. */
export function holdStartedEvent(facts: {
  reasonName: string;
  expectedAt: Date;
  parts: readonly {
    name: string;
    quantity: number;
    supplier?: string | null;
  }[];
  decision: 'PENDING' | 'CONFIRMED';
  note: string | null;
}): AuditEventData {
  return {
    action: 'HOLD_STARTED',
    changes: [
      { field: 'holdReason', before: null, after: facts.reasonName },
      {
        field: 'expectedAt',
        before: null,
        after: facts.expectedAt.toISOString(),
      },
      ...(facts.parts.length > 0
        ? [
            {
              field: 'holdParts',
              before: null,
              after: facts.parts.map(holdPartLine).join('; '),
            },
          ]
        : []),
      { field: 'holdDecision', before: null, after: facts.decision },
    ],
    note: facts.note,
  };
}

/** Confirmed by an approver. */
export function holdConfirmedEvent(requesterName: string): AuditEventData {
  return {
    action: 'HOLD_CONFIRMED',
    changes: [
      { field: 'requester', before: null, after: requesterName },
      { field: 'holdDecision', before: 'PENDING', after: 'CONFIRMED' },
    ],
    note: null,
  };
}

/** Rejected with a reason; an open hold also ends here (end cause REJECTED). */
export function holdRejectedEvent(
  requesterName: string,
  reason: string,
  endsHold: boolean,
): AuditEventData {
  return {
    action: 'HOLD_REJECTED',
    changes: [
      { field: 'requester', before: null, after: requesterName },
      { field: 'holdDecision', before: 'PENDING', after: 'REJECTED' },
      ...(endsHold
        ? [{ field: 'endCause', before: null, after: 'REJECTED' }]
        : []),
    ],
    note: reason,
  };
}

/** Ended: resumed, or by System with the move that left On hold (outsourced, cancelled, override). */
export function holdEndedEvent(
  cause: 'RESUMED' | 'OUTSOURCED' | 'CANCELLED' | 'OVERRIDE',
): AuditEventData {
  return {
    action: 'HOLD_ENDED',
    changes: [{ field: 'endCause', before: null, after: cause }],
    note: null,
  };
}

/** The expected date moved, with the reason as its note. */
export function holdDateChangedEvent(
  before: Date,
  after: Date,
  reason: string,
): AuditEventData {
  return {
    action: 'HOLD_DATE_CHANGED',
    changes: [
      {
        field: 'expectedAt',
        before: before.toISOString(),
        after: after.toISOString(),
      },
    ],
    note: reason,
  };
}
