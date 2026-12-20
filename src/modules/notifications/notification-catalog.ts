import type { PermissionKey } from '../../auth/permissions/catalog';
import type { SettingKey } from '../../settings/catalog';

// Spec 0031, Event catalog and Wording: the one definition of every notification type. A new
// type (transfers, holds, stuck alerts) adds one entry here and nothing else in this module.

export const NOTIFICATION_TYPES = [
  'ticket.assigned',
  'ticket.unassigned',
  // Spec 0034, AC-11: transfer requests
  'transfer.requested',
  'transfer.approved',
  'transfer.rejected',
  // Spec 0038, 0004 AC-44 and AC-46: outside shop costs waiting for approval, and the answer
  'outsource.approval_needed',
  'outsource.approved',
  'outsource.returned',
  'ticket.sent_back',
  'ticket.verify_requested',
  'ticket.verified',
  'ticket.cancelled',
  // Spec 0046, AC-18: a ticket moved to another garage
  'ticket.moved_garage',
  // Spec 0033, AC-7: an Admin override
  'ticket.status_overridden',
  'ticket.override_verification',
  'ticket.priority_changed',
  'ticket.due_changed',
  'ticket.due_soon',
  'ticket.overdue',
  'referral.received',
  'expedite.received',
  // Spec 0029 (child 0005), AC-28: a beyond repair close asked VMMS to retire the truck, and
  // VMMS answered
  'retirement.requested',
  'retirement.decided',
  // Spec 0041, AC-37 and AC-38: a subscribed report, and a subscription that stopped
  'report.ready',
  'report.subscription_paused',
  // Spec 0044, AC-32: the person who flagged a guide unsafe hears how it ended
  'knowledge.flag_outcome',
  // Spec 0039, AC-17: a running clock stopped itself
  'timelog.auto_stopped',
  // Spec 0049, AC-19: holds
  'hold.requested',
  'hold.confirmed',
  'hold.rejected',
  'hold.late',
  // A person deleted their own account (welinc-auth): the Chief and Admin of their garages
  'person.account_deleted',
] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export type NotificationCategory =
  'REPAIR' | 'VERIFICATION' | 'DEADLINE' | 'INTEGRATION' | 'REPORTS';
export type NotificationSeverity = 'INFO' | 'WARNING' | 'CRITICAL';

/** Allow listed targets, never a URL (Key invariants). */
export type NotificationTargetType =
  | 'REPAIR_TICKET'
  | 'REFERRAL'
  // Spec 0041: both carry the subscription's id; the report itself is in `data`
  | 'REPORT'
  | 'REPORT_SUBSCRIPTIONS'
  // Spec 0044: carries the knowledge entry's id
  | 'KNOWLEDGE_ENTRY';

/**
 * Who receives a type. `changed`: the mechanics the event names (added or removed). `assigned`:
 * the ticket's mechanics at the moment of the change. `permission`: every active VRMS person
 * whose roles hold the key (AC-3).
 */
export type RecipientRule =
  | { kind: 'changed' }
  | { kind: 'assigned' }
  | { kind: 'permission'; key: PermissionKey }
  // Spec 0038: the sender and the closer of the ticket's open (or just decided) shop job. The
  // sender holds an outsourced ticket's deadline (0002 AC-21), so a locked bell covers them too
  | { kind: 'outsourceSender' }
  | { kind: 'outsourceCloser' }
  // Spec 0041: the one person the event names (data.recipientUserId); `key` says who the
  // settings view lists the type for
  | { kind: 'person'; key: PermissionKey };

/** The values one item's text is filled from, frozen into `data` at create. */
export type NotificationData = Record<string, string | number | null>;

type Text = { title: string; message: string };

export type CatalogEntry = {
  /** One line label for the settings view (slice 3). */
  label: string;
  /** The settings view's section. */
  group:
    | 'Your work'
    | 'Requests'
    | 'Verification'
    | 'Deadlines'
    | 'Other systems'
    | 'Reports';
  category: NotificationCategory;
  /** Fixed, or worked out from the data (raised priority, earlier date). */
  severity: (data: NotificationData) => NotificationSeverity;
  recipients: RecipientRule[];
  /**
   * Bell locked: `all` for every recipient, `assigned` only for the assigned mechanics
   * (`ticket.overdue`, AC-18), `none` otherwise.
   */
  bellLocked: 'all' | 'assigned' | 'none';
  /** The starting `notifications.email.<type>` setting (AC-20). */
  emailDefault: boolean;
  /** VRMS spec 0035, AC-20: the starting value of its "Push by default" switch. */
  pushDefault: boolean;
  target: NotificationTargetType;
  /** Keys the caller or the ticket snapshot must give. */
  text: (data: NotificationData, actor: string) => Text;
};

const PRIORITY_RANK: Record<string, number> = {
  LOW: 0,
  MEDIUM: 1,
  HIGH: 2,
  CRITICAL: 3,
};

/** First 120 characters of a quoted note (Wording table). */
export function clip(text: unknown, max = 120): string {
  const s = typeof text === 'string' ? text.trim().replace(/\s+/g, ' ') : '';
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Priority in words, as the ticket pages show it. */
function priorityWord(value: unknown): string {
  const s = typeof value === 'string' ? value : '';
  return s.charAt(0) + s.slice(1).toLowerCase();
}

const MANILA = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Manila',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

const MANILA_DAY = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Manila',
  weekday: 'short',
});

/** `Thu` in Asia/Manila: a hold's back or due day (spec 0049, AC-19). */
export function manilaDay(value: Date | string | null | undefined): string {
  if (!value) return 'no date';
  return MANILA_DAY.format(typeof value === 'string' ? new Date(value) : value);
}

/** `Nov 28, 3:00 PM` in Asia/Manila (Wording). */
export function manilaShort(value: Date | string | null | undefined): string {
  if (!value) return 'no date';
  const date = typeof value === 'string' ? new Date(value) : value;
  return MANILA.format(date);
}

const s = (data: NotificationData, key: string) => String(data[key] ?? '');

/** Spec 0033, AC-7: both override types read the same; `from` and `to` are status labels. */
function overrideText(d: NotificationData, actor: string): Text {
  return {
    title: `${s(d, 'repairNumber')} status changed`,
    message: `${actor} changed it from ${s(d, 'from')} to ${s(d, 'to')}: "${s(d, 'reason')}"`,
  };
}

export const NOTIFICATION_CATALOG: Record<NotificationType, CatalogEntry> = {
  'ticket.assigned': {
    label: 'You are assigned to a ticket',
    group: 'Your work',
    category: 'REPAIR',
    severity: () => 'INFO',
    recipients: [{ kind: 'changed' }],
    bellLocked: 'all',
    emailDefault: true,
    pushDefault: true,
    target: 'REPAIR_TICKET',
    text: (d, actor) => ({
      title: `Assigned to ${s(d, 'repairNumber')}`,
      message: d.issue
        ? `${actor} assigned you to ${s(d, 'plate')} (${s(d, 'issue')}).`
        : `${actor} assigned you to ${s(d, 'plate')}.`,
    }),
  },
  'ticket.unassigned': {
    label: 'You are removed from a ticket',
    group: 'Your work',
    category: 'REPAIR',
    severity: () => 'INFO',
    recipients: [{ kind: 'changed' }],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: true,
    target: 'REPAIR_TICKET',
    text: (d, actor) => ({
      title: `Removed from ${s(d, 'repairNumber')}`,
      message: `${actor} removed you from ${s(d, 'plate')}.`,
    }),
  },
  // Spec 0034, AC-11: everyone who can decide hears of a new request; the requester hears the answer
  'transfer.requested': {
    label: 'A mechanic asks to hand off a ticket',
    group: 'Requests',
    category: 'REPAIR',
    severity: () => 'INFO',
    recipients: [{ kind: 'permission', key: 'ticket.assign' }],
    bellLocked: 'none',
    emailDefault: true,
    pushDefault: true,
    target: 'REPAIR_TICKET',
    text: (d, actor) => ({
      title: `Transfer requested on ${s(d, 'repairNumber')}`,
      message: `${actor} asks to hand off ${s(d, 'plate')}: ${s(d, 'reason')}.`,
    }),
  },
  'transfer.approved': {
    label: 'Your transfer request is approved',
    group: 'Requests',
    category: 'REPAIR',
    severity: () => 'INFO',
    recipients: [{ kind: 'changed' }],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: true,
    target: 'REPAIR_TICKET',
    text: (d, actor) => ({
      title: `Transfer approved on ${s(d, 'repairNumber')}`,
      message: d.replacement
        ? `${actor} approved your handoff of ${s(d, 'plate')}; ${s(d, 'replacement')} takes over.`
        : `${actor} approved your handoff of ${s(d, 'plate')}.`,
    }),
  },
  'transfer.rejected': {
    label: 'Your transfer request is rejected',
    group: 'Requests',
    category: 'REPAIR',
    severity: () => 'WARNING',
    recipients: [{ kind: 'changed' }],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: true,
    target: 'REPAIR_TICKET',
    text: (d, actor) => ({
      title: `Transfer rejected on ${s(d, 'repairNumber')}`,
      message: `${actor} rejected your handoff of ${s(d, 'plate')}: "${s(d, 'reason')}"`,
    }),
  },
  // Spec 0038, 0004 AC-44 and AC-46
  'outsource.approval_needed': {
    label: 'An outside shop cost waits for approval',
    group: 'Requests',
    category: 'REPAIR',
    severity: () => 'WARNING',
    recipients: [{ kind: 'permission', key: 'ticket.outsource.approve' }],
    bellLocked: 'none',
    emailDefault: true,
    pushDefault: false,
    target: 'REPAIR_TICKET',
    text: (d, actor) => ({
      title: `${s(d, 'repairNumber')} waits for approval`,
      message: `${actor} closed the shop job for ${s(d, 'plate')} at ${s(d, 'shop')}. The cost needs your approval.`,
    }),
  },
  'outsource.approved': {
    label: 'Your outside shop job is approved',
    group: 'Your work',
    category: 'REPAIR',
    severity: () => 'INFO',
    recipients: [{ kind: 'outsourceCloser' }, { kind: 'outsourceSender' }],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: false,
    target: 'REPAIR_TICKET',
    text: (d, actor) => ({
      title: `${s(d, 'repairNumber')} shop cost approved`,
      message: `${actor} approved the ${s(d, 'shop')} job for ${s(d, 'plate')}. The ticket is closed.`,
    }),
  },
  'outsource.returned': {
    label: 'Your outside shop close is returned',
    group: 'Your work',
    category: 'REPAIR',
    severity: () => 'WARNING',
    recipients: [{ kind: 'outsourceCloser' }],
    bellLocked: 'none',
    emailDefault: true,
    pushDefault: false,
    target: 'REPAIR_TICKET',
    text: (d, actor) => ({
      title: `${s(d, 'repairNumber')} shop job returned`,
      message: `${actor} returned the ${s(d, 'shop')} job for ${s(d, 'plate')}: "${s(d, 'reason')}"`,
    }),
  },
  'ticket.sent_back': {
    label: 'Your ticket is sent back',
    group: 'Your work',
    category: 'REPAIR',
    severity: () => 'WARNING',
    recipients: [{ kind: 'assigned' }],
    bellLocked: 'all',
    emailDefault: false,
    pushDefault: true,
    target: 'REPAIR_TICKET',
    text: (d, actor) => ({
      title: `${s(d, 'repairNumber')} sent back`,
      message: d.remarks
        ? `${actor} sent it back: "${s(d, 'remarks')}"`
        : `${actor} sent it back.`,
    }),
  },
  'ticket.verify_requested': {
    label: 'A ticket waits for verification',
    group: 'Verification',
    category: 'VERIFICATION',
    severity: () => 'INFO',
    recipients: [{ kind: 'permission', key: 'ticket.verify' }],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: true,
    target: 'REPAIR_TICKET',
    text: (d) => ({
      title: `${s(d, 'repairNumber')} waits for verification`,
      message: d.issue
        ? `${s(d, 'plate')} (${s(d, 'issue')}) is ready for you to verify.`
        : `${s(d, 'plate')} is ready for you to verify.`,
    }),
  },
  'ticket.verified': {
    label: 'Your ticket is verified and closed',
    group: 'Your work',
    category: 'REPAIR',
    severity: () => 'INFO',
    recipients: [{ kind: 'assigned' }],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: false,
    target: 'REPAIR_TICKET',
    text: (d, actor) => ({
      title: `${s(d, 'repairNumber')} closed`,
      message: `${actor} verified and closed ${s(d, 'plate')}.`,
    }),
  },
  'ticket.cancelled': {
    label: 'Your ticket is cancelled',
    group: 'Your work',
    category: 'REPAIR',
    severity: () => 'WARNING',
    recipients: [{ kind: 'assigned' }],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: true,
    target: 'REPAIR_TICKET',
    text: (d, actor) => ({
      title: `${s(d, 'repairNumber')} cancelled`,
      message: d.reason
        ? `${actor} cancelled ${s(d, 'plate')}: "${s(d, 'reason')}"`
        : `${actor} cancelled ${s(d, 'plate')}.`,
    }),
  },
  // Spec 0033, AC-7: an Admin status override. The mechanics always hear of it; the verifiers only
  // when it moves into or out of For verification, or closes (applyStatusMove decides)
  // Spec 0046, AC-18: its mechanics and the new garage's assigners hear of the move
  'ticket.moved_garage': {
    label: 'A ticket moves to another garage',
    group: 'Your work',
    category: 'REPAIR',
    severity: () => 'INFO',
    recipients: [
      { kind: 'assigned' },
      { kind: 'permission', key: 'ticket.assign' },
    ],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: true,
    target: 'REPAIR_TICKET',
    text: (d, actor) => ({
      title: `${s(d, 'repairNumber')} moved to ${s(d, 'garage')}`,
      message: `${actor} moved it from ${s(d, 'fromGarage')} to ${s(d, 'garage')}: "${clip(d.reason)}"`,
    }),
  },
  'ticket.status_overridden': {
    label: "An Admin changes your ticket's status",
    group: 'Your work',
    category: 'REPAIR',
    severity: () => 'WARNING',
    recipients: [{ kind: 'assigned' }],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: true,
    target: 'REPAIR_TICKET',
    text: overrideText,
  },
  'ticket.override_verification': {
    label: 'An override skips or changes verification',
    group: 'Verification',
    category: 'VERIFICATION',
    severity: () => 'WARNING',
    recipients: [{ kind: 'permission', key: 'ticket.verify' }],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: false,
    target: 'REPAIR_TICKET',
    text: overrideText,
  },
  'ticket.priority_changed': {
    label: 'The priority of your ticket changes',
    group: 'Your work',
    category: 'REPAIR',
    severity: (d) =>
      (PRIORITY_RANK[s(d, 'priority')] ?? 0) >
      (PRIORITY_RANK[s(d, 'oldPriority')] ?? 0)
        ? 'WARNING'
        : 'INFO',
    recipients: [{ kind: 'assigned' }],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: false,
    target: 'REPAIR_TICKET',
    text: (d, actor) => ({
      title: `${s(d, 'repairNumber')} is now ${priorityWord(d.priority)}`,
      message:
        `${actor} changed the priority from ${priorityWord(d.oldPriority)} to ${priorityWord(d.priority)}.` +
        (d.dueAt ? ` Due ${manilaShort(s(d, 'dueAt'))}.` : ''),
    }),
  },
  'ticket.due_changed': {
    label: 'The due date of your ticket changes',
    group: 'Deadlines',
    category: 'DEADLINE',
    severity: (d) =>
      d.dueAt &&
      d.oldDueAt &&
      new Date(s(d, 'dueAt')) < new Date(s(d, 'oldDueAt'))
        ? 'WARNING'
        : 'INFO',
    recipients: [{ kind: 'assigned' }],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: false,
    target: 'REPAIR_TICKET',
    text: (d) => ({
      title: `${s(d, 'repairNumber')} due date changed`,
      message: `Now due ${manilaShort(d.dueAt as string | null)} (was ${manilaShort(d.oldDueAt as string | null)}).`,
    }),
  },
  'ticket.due_soon': {
    label: 'Your ticket is due soon',
    group: 'Deadlines',
    category: 'DEADLINE',
    severity: () => 'WARNING',
    // Spec 0038, 0002 AC-21: an outsourced ticket's deadline is its sender's
    recipients: [{ kind: 'assigned' }, { kind: 'outsourceSender' }],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: true,
    target: 'REPAIR_TICKET',
    text: (d) => ({
      title: `${s(d, 'repairNumber')} due soon`,
      message: `${s(d, 'plate')} is due ${manilaShort(d.dueAt as string | null)}.`,
    }),
  },
  'ticket.overdue': {
    label: 'A ticket is overdue',
    group: 'Deadlines',
    category: 'DEADLINE',
    severity: () => 'CRITICAL',
    recipients: [
      { kind: 'assigned' },
      { kind: 'outsourceSender' },
      { kind: 'permission', key: 'ticket.verify' },
    ],
    bellLocked: 'assigned',
    emailDefault: true,
    pushDefault: true,
    target: 'REPAIR_TICKET',
    text: (d) => ({
      title: `${s(d, 'repairNumber')} is overdue`,
      message: `${s(d, 'plate')} was due ${manilaShort(d.dueAt as string | null)}.`,
    }),
  },
  'referral.received': {
    label: 'VMMMS refers a truck',
    group: 'Other systems',
    category: 'INTEGRATION',
    severity: () => 'INFO',
    recipients: [{ kind: 'permission', key: 'integration.respond' }],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: false,
    target: 'REFERRAL',
    text: (d) => ({
      title: 'New referral from VMMMS',
      message: `${s(d, 'plate')}, ${s(d, 'findingsCount')} ${Number(d.findingsCount) === 1 ? 'finding' : 'findings'} from ${s(d, 'woNumber')}.`,
    }),
  },
  'expedite.received': {
    label: 'BMS asks to hurry a ticket',
    group: 'Other systems',
    category: 'INTEGRATION',
    severity: () => 'WARNING',
    recipients: [{ kind: 'permission', key: 'integration.respond' }],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: false,
    target: 'REPAIR_TICKET',
    text: (d) => ({
      title: `Expedite request for ${s(d, 'repairNumber')}`,
      message: d.reason
        ? `BMS asks to hurry ${s(d, 'plate')} for ${s(d, 'joNumber')}: "${s(d, 'reason')}"`
        : `BMS asks to hurry ${s(d, 'plate')} for ${s(d, 'joNumber')}.`,
    }),
  },
  'retirement.requested': {
    label: 'VMMMS is asked to retire a truck',
    group: 'Other systems',
    category: 'INTEGRATION',
    severity: () => 'INFO',
    // The Admins: whoever verifies may raise it, the Admins follow it with VMMS
    recipients: [{ kind: 'permission', key: 'integration.respond' }],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: false,
    target: 'REPAIR_TICKET',
    text: (d, actor) => ({
      title: `VMMMS is asked to retire ${s(d, 'plate')}`,
      message:
        `${actor} closed ${s(d, 'repairNumber')} as beyond repair: "${clip(d.reason)}"` +
        (d.estimatedRepairCost !== null && d.estimatedRepairCost !== undefined
          ? ` Estimated repair cost ₱${Number(d.estimatedRepairCost).toLocaleString('en-US')}.`
          : ''),
    }),
  },
  'retirement.decided': {
    label: 'VMMMS decides on retiring a truck',
    group: 'Other systems',
    category: 'INTEGRATION',
    // Declined opens a new ticket someone has to pick up
    severity: (d) => (d.decision === 'DECLINED' ? 'WARNING' : 'INFO'),
    recipients: [{ kind: 'permission', key: 'integration.respond' }],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: false,
    target: 'REPAIR_TICKET',
    text: (d) =>
      d.decision === 'DECLINED'
        ? {
            title: `VMMMS declined retiring ${s(d, 'plate')}`,
            message: d.newRepairNumber
              ? `${s(d, 'newRepairNumber')} is open for it: "${s(d, 'reason')}"`
              : `"${s(d, 'reason')}"`,
          }
        : {
            title: `VMMMS retired ${s(d, 'plate')}`,
            message: `${s(d, 'repairNumber')} was its last repair.`,
          },
  },
  'report.ready': {
    label: 'Report ready',
    group: 'Reports',
    category: 'REPORTS',
    severity: () => 'INFO',
    recipients: [{ kind: 'person', key: 'reports.view' }],
    bellLocked: 'none',
    emailDefault: true,
    pushDefault: false,
    target: 'REPORT',
    text: (d) => ({
      // Spec 0041: "<Report>: <headline> (<period>)", the subscription email's subject line
      title: `${s(d, 'reportName')}: ${s(d, 'headline')}${s(d, 'periodLabel') ? ` (${s(d, 'periodLabel')})` : ''}`,
      message: s(d, 'summary'),
    }),
  },
  'report.subscription_paused': {
    label: 'Report subscription paused',
    group: 'Reports',
    category: 'REPORTS',
    severity: () => 'INFO',
    recipients: [{ kind: 'person', key: 'reports.view' }],
    bellLocked: 'none',
    emailDefault: true,
    pushDefault: false,
    target: 'REPORT_SUBSCRIPTIONS',
    text: (d) => ({
      title: 'Report subscription paused',
      message: `${s(d, 'reportName')}: ${s(d, 'reason')}`,
    }),
  },
  'knowledge.flag_outcome': {
    label: 'Your unsafe flag on a guide is answered',
    group: 'Your work',
    category: 'REPAIR',
    severity: () => 'INFO',
    recipients: [{ kind: 'person', key: 'knowledge.suggest' }],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: false,
    target: 'KNOWLEDGE_ENTRY',
    // `version` set: a publish fixed it, `reason` is its note. Else a publisher cleared it
    text: (d) => ({
      title: d.version ? 'Unsafe flag fixed' : 'Unsafe flag cleared',
      message: d.version
        ? `Your unsafe flag on '${s(d, 'guideName')}' was fixed in v${s(d, 'version')}: ${s(d, 'reason')}`
        : `Your unsafe flag on '${s(d, 'guideName')}' was cleared: ${s(d, 'reason')}`,
    }),
  },
  'timelog.auto_stopped': {
    label: 'Your clock stopped itself',
    group: 'Your work',
    category: 'REPAIR',
    severity: () => 'INFO',
    recipients: [{ kind: 'person', key: 'ticket.work' }],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: true,
    target: 'REPAIR_TICKET',
    text: (d) => ({
      title: 'Your clock stopped',
      message: `Your clock on ${s(d, 'plate')} stopped at ${s(d, 'stoppedAt')}`,
    }),
  },
  // Spec 0049, AC-19: a hold waiting for confirmation, its answer, and a hold past its date.
  // Who hears confirmed and rejected is worked out by the hold action (mechanicIds)
  'hold.requested': {
    label: 'A mechanic puts a ticket on hold',
    group: 'Requests',
    category: 'REPAIR',
    severity: () => 'INFO',
    recipients: [{ kind: 'permission', key: 'ticket.hold.approve' }],
    bellLocked: 'none',
    emailDefault: true,
    pushDefault: true,
    target: 'REPAIR_TICKET',
    text: (d, actor) => ({
      title: `Hold on ${s(d, 'repairNumber')} to confirm`,
      message: `${actor} put ${s(d, 'plate')} on hold: ${s(d, 'holdReason')}, back ${manilaDay(d.expectedAt as string | null)}.`,
    }),
  },
  'hold.confirmed': {
    label: 'Your hold is confirmed',
    group: 'Requests',
    category: 'REPAIR',
    severity: () => 'INFO',
    recipients: [{ kind: 'changed' }],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: true,
    target: 'REPAIR_TICKET',
    text: (d) => ({
      title: `Hold confirmed on ${s(d, 'repairNumber')}`,
      message: `Your hold on ${s(d, 'plate')} is confirmed.`,
    }),
  },
  'hold.rejected': {
    label: 'A hold is rejected',
    group: 'Requests',
    category: 'REPAIR',
    severity: () => 'WARNING',
    recipients: [{ kind: 'changed' }],
    bellLocked: 'none',
    emailDefault: true,
    pushDefault: true,
    target: 'REPAIR_TICKET',
    text: (d) => ({
      title: `Hold rejected on ${s(d, 'repairNumber')}`,
      message: `Hold on ${s(d, 'plate')} rejected: "${clip(d.reason)}"`,
    }),
  },
  'hold.late': {
    label: 'A hold is past its expected date',
    group: 'Deadlines',
    category: 'DEADLINE',
    severity: () => 'WARNING',
    recipients: [
      { kind: 'assigned' },
      { kind: 'permission', key: 'ticket.hold.approve' },
    ],
    bellLocked: 'none',
    emailDefault: true,
    pushDefault: true,
    target: 'REPAIR_TICKET',
    text: (d) => ({
      title: `${s(d, 'repairNumber')} hold is past its date`,
      message:
        d.reasonCode === 'parts'
          ? `Parts for ${s(d, 'plate')} were due ${manilaDay(d.expectedAt as string | null)}.`
          : `${s(d, 'plate')} was due back from its hold ${manilaDay(d.expectedAt as string | null)}.`,
    }),
  },
  // The directory feed's `deleted` for someone in VRMS: who left and how many open tickets lost
  // them. One per garage that had their tickets (target: one of them), else their home garage
  'person.account_deleted': {
    label: 'Someone deleted their account',
    group: 'Your work',
    category: 'REPAIR',
    severity: (d) => (Number(d.count ?? 0) > 0 ? 'WARNING' : 'INFO'),
    recipients: [{ kind: 'permission', key: 'ticket.assign' }],
    bellLocked: 'none',
    emailDefault: false,
    pushDefault: false,
    target: 'REPAIR_TICKET',
    text: (d) => {
      const count = Number(d.count ?? 0);
      return {
        title: `${s(d, 'personName')} deleted their account`,
        message: `${s(d, 'personName')} deleted their account, ${count} ${count === 1 ? 'ticket' : 'tickets'} unassigned.`,
      };
    },
  },
};

// VRMS spec 0035, AC-37: made up values, for the settings preview
const EXAMPLE_ACTOR = 'Alex Cruz';
const EXAMPLE_DATA: NotificationData = {
  stoppedAt: '17:00',
  repairNumber: 'REP-20261201-A1B2',
  guideName: 'Brake pads worn',
  personName: 'Juan Dela Cruz',
  plate: 'ABC 1234',
  issue: 'Brakes',
  reason: 'Waiting on a part',
  garage: 'Marikina',
  fromGarage: 'Sta. Rosa',
  remarks: 'Please check the left side again',
  replacement: 'Sam Reyes',
  shop: 'Northside Auto Works',
  from: 'In progress',
  to: 'On hold',
  priority: 'HIGH',
  oldPriority: 'MEDIUM',
  dueAt: '2026-12-04T07:00:00.000Z',
  oldDueAt: '2026-12-05T07:00:00.000Z',
  findingsCount: 3,
  woNumber: 'WO-0001',
  joNumber: 'JO-0001',
  estimatedRepairCost: 85000,
  decision: 'APPROVED',
  newRepairNumber: null,
  reportName: 'Overdue tickets',
  headline: '4 overdue',
  summary: 'Overdue: 4, Critical: 1. As of 2026-12-05',
  holdReason: 'Waiting for parts',
  reasonCode: 'parts',
  expectedAt: '2026-12-03T06:00:00.000Z',
};

/** The type's own wording over sample data, so a preview never drifts from the real text. */
export function exampleText(type: NotificationType): Text {
  return NOTIFICATION_CATALOG[type].text(EXAMPLE_DATA, EXAMPLE_ACTOR);
}

export function isNotificationType(value: string): value is NotificationType {
  return (NOTIFICATION_TYPES as readonly string[]).includes(value);
}

/** The settings key of a type's email default: `notifications.email.ticket_assigned`. */
export function emailSettingKey(type: NotificationType): EmailSettingKey {
  return `notifications.email.${type.replace('.', '_')}` as EmailSettingKey;
}

/** The settings key of a type's push default: `notifications.push.ticket_assigned`. */
export function pushSettingKey(type: NotificationType): PushSettingKey {
  return `notifications.push.${type.replace('.', '_')}` as PushSettingKey;
}

/** The push default keys (VRMS spec 0035, AC-20; 17 there, plus the two retirement types). */
export type PushSettingKey = Extract<
  SettingKey,
  `notifications.push.${string}`
>;

/** The email default keys (type only import: the settings catalog imports this file). */
export type EmailSettingKey = Extract<
  SettingKey,
  `notifications.email.${string}`
>;

/** Title and message lengths the columns hold. */
export const TITLE_MAX = 120;
export const MESSAGE_MAX = 300;
