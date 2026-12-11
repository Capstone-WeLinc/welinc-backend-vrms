import {
  NOTIFICATION_CATALOG,
  type NotificationType,
} from '../modules/notifications/notification-catalog';

// Spec 0012, AC-1: the one definition of settings. app_settings stores only the values an Admin
// changed; a key with no row takes its default here (AC-2).
//
// Rule for later features: a new tunable is one entry here, read through SettingsService.get.
// Every module defaults to on, and the Python service relies on that (AC-17).

export const MODULES = ['ai', 'analytics', 'knowledge'] as const;
export type ModuleName = (typeof MODULES)[number];

export const MODULE_LABELS: Record<ModuleName, string> = {
  ai: 'AI',
  analytics: 'Analytics',
  knowledge: 'Knowledge base',
};

type BaseEntry = {
  key: string;
  group: string;
  label: string;
  description: string;
};

export type ModuleEntry = BaseEntry & {
  kind: 'module';
  type: 'boolean';
  default: boolean;
  /** What turns off with it, shown in the confirm dialog. */
  hides: readonly string[];
  /** Module keys this one needs on (AC-9). */
  requires?: readonly string[];
};

export type ValueEntry = BaseEntry & {
  kind: 'value';
  type: 'int';
  default: number;
  min: number;
  max: number;
  unit: string;
  /** The module this value belongs to, for the hub's "module is off" note (AC-23). */
  module?: ModuleName;
};

/** A time of day (spec 0039): whole minutes after midnight, shown as a time input. */
export type TimeOfDayEntry = BaseEntry & {
  kind: 'value';
  type: 'time';
  default: number;
  min: number;
  max: number;
  /** Minutes between allowed values. */
  step: number;
  module?: ModuleName;
};

/** A yes or no value that is not a module switch (spec 0015). */
export type ToggleEntry = BaseEntry & {
  kind: 'value';
  type: 'boolean';
  default: boolean;
  module?: ModuleName;
};

/** An http or https URL text value, optionally allowed to be empty (spec 0047, AC-24). */
export type UrlEntry = BaseEntry & {
  kind: 'value';
  type: 'url';
  default: string;
  allowEmpty?: boolean;
  module?: ModuleName;
};

export type SettingEntry =
  ModuleEntry | ValueEntry | ToggleEntry | TimeOfDayEntry | UrlEntry;

/** `ticket.assigned` → `ticket_assigned`: setting keys keep one dot per level. */
type Underscored<T extends string> = T extends `${infer A}.${infer B}`
  ? `${A}_${Underscored<B>}`
  : T;

/**
 * VRMS spec 0031, AC-20: one "Email by default" switch per notification type. The label and the
 * starting value come from the notification catalog, so the two lists can never drift.
 */
function emailDefault<const T extends NotificationType>(type: T) {
  const entry = NOTIFICATION_CATALOG[type];
  return {
    key: `notifications.email.${type.replace('.', '_') as Underscored<T>}`,
    kind: 'value',
    group: 'Email by default',
    label: entry.label,
    description:
      "Starts on for anyone who hasn't chosen in their bell's settings.",
    type: 'boolean',
    default: entry.emailDefault,
  } as const;
}
/**
 * VRMS spec 0035, AC-20: one "Push by default" switch per notification type, from the catalog's
 * `pushDefault`, like the email defaults.
 */
function pushDefault<const T extends NotificationType>(type: T) {
  const entry = NOTIFICATION_CATALOG[type];
  return {
    key: `notifications.push.${type.replace('.', '_') as Underscored<T>}`,
    kind: 'value',
    group: 'Push by default',
    label: entry.label,
    description:
      "Starts on for anyone who hasn't chosen in their notification settings. Reaches phones with the WeLinc app.",
    type: 'boolean',
    default: entry.pushDefault,
  } as const;
}
export type SettingValue = number | boolean | string;

export const SETTINGS_CATALOG = [
  {
    key: 'module.ai',
    kind: 'module',
    group: 'Modules',
    label: 'AI',
    description:
      'AI suggestions on repair tickets and the AI service behind them.',
    type: 'boolean',
    default: true,
    requires: ['module.knowledge'],
    hides: [
      'AI notes and AI guesses on repair tickets',
      'AI flags and Draft with AI',
      'Issue embedding',
    ],
  },
  {
    key: 'module.analytics',
    kind: 'module',
    group: 'Modules',
    label: 'Analytics',
    description: 'Fleet analytics dashboards and the data refresh behind them.',
    type: 'boolean',
    default: true,
    hides: ['Analytics page and its charts', 'The analytics data refresh'],
  },
  {
    key: 'module.knowledge',
    kind: 'module',
    group: 'Modules',
    label: 'Knowledge base',
    description: 'The fix library, its suggestions and known fixes on tickets.',
    type: 'boolean',
    default: true,
    hides: [
      'Knowledge base pages',
      'Suggestions',
      "The repair form's known fix picker and auto fill",
      'The "What fixed it" step',
    ],
  },
  {
    key: 'knowledge.min_samples',
    kind: 'value',
    group: 'Knowledge base',
    label: 'Repairs before typical time and cost',
    description:
      'Closed repairs needed before the typical time and cost replace the estimate.',
    type: 'int',
    default: 3,
    min: 1,
    max: 20,
    unit: 'repairs',
    module: 'knowledge',
  },
  {
    key: 'knowledge.repeat_threshold',
    kind: 'value',
    group: 'Knowledge base',
    label: 'Repairs that mark a repeat vehicle',
    description:
      'Linked repairs on one vehicle that make it "keeps coming back".',
    type: 'int',
    default: 2,
    min: 2,
    max: 10,
    unit: 'repairs',
    module: 'knowledge',
  },
  {
    key: 'knowledge.repeat_window_days',
    kind: 'value',
    group: 'Knowledge base',
    label: 'Repeat vehicle look-back',
    description: 'How far back the repeat count looks.',
    type: 'int',
    default: 365,
    min: 30,
    max: 1095,
    unit: 'days',
    module: 'knowledge',
  },
  {
    key: 'knowledge.group_min_size',
    kind: 'value',
    group: 'Knowledge base',
    label: 'Smallest suggested group',
    description:
      'Similar unlinked issues needed before they show as a suggestion.',
    type: 'int',
    default: 3,
    min: 2,
    max: 20,
    unit: 'issues',
    module: 'knowledge',
  },
  {
    // Spec 0044
    key: 'knowledge.review_months',
    kind: 'value',
    group: 'Knowledge base',
    label: 'Review every',
    description:
      'How long after publishing or reviewing a guide until it is due for review again.',
    type: 'int',
    default: 6,
    min: 1,
    max: 36,
    unit: 'months',
    module: 'knowledge',
  },
  {
    // Spec 0044
    key: 'knowledge.rate_min_uses',
    kind: 'value',
    group: 'Knowledge base',
    label: 'Uses before Fixed first time shows',
    description:
      'Closed repairs using a guide before its Fixed first time percentage shows.',
    type: 'int',
    default: 5,
    min: 3,
    max: 50,
    unit: 'uses',
    module: 'knowledge',
  },
  {
    // Spec 0044
    key: 'knowledge.rate_warn_percent',
    kind: 'value',
    group: 'Knowledge base',
    label: 'Needs review when Fixed first time is at or below',
    description: 'A guide whose Fixed first time falls to this needs review.',
    type: 'int',
    default: 70,
    min: 10,
    max: 99,
    unit: '%',
    module: 'knowledge',
  },
  {
    // Spec 0044
    key: 'knowledge.skip_min_offers',
    kind: 'value',
    group: 'Knowledge base',
    label: 'Suggestions before the skip rule counts',
    description: 'Answered suggestions of a guide before skipping can flag it.',
    type: 'int',
    default: 5,
    min: 3,
    max: 50,
    unit: 'suggestions',
    module: 'knowledge',
  },
  {
    // Spec 0044
    key: 'knowledge.skip_warn_percent',
    kind: 'value',
    group: 'Knowledge base',
    label: 'Needs review when skipped at least',
    description: 'A guide skipped at least this often needs review.',
    type: 'int',
    default: 50,
    min: 10,
    max: 100,
    unit: '%',
    module: 'knowledge',
  },
  {
    // Spec 0044
    key: 'knowledge.reason_repeat_count',
    kind: 'value',
    group: 'Knowledge base',
    label: 'Same reason or ticket change before review',
    description:
      'How many times the same reason or ticket step change comes up before it needs review.',
    type: 'int',
    default: 3,
    min: 2,
    max: 20,
    unit: 'times',
    module: 'knowledge',
  },
  {
    // Spec 0013, AC-18
    key: 'ai.embed_catchup_days',
    kind: 'value',
    group: 'AI',
    label: 'Days of issues AI prepares each night',
    description:
      'How far back the catch up job looks for issues that have no embedding yet.',
    type: 'int',
    default: 30,
    min: 1,
    max: 365,
    unit: 'days',
    module: 'ai',
  },
  // Spec 0042, AC-29
  {
    key: 'ai.known_fix_match',
    kind: 'value',
    group: 'AI',
    label: 'Guide must be this alike to lead',
    description:
      'How close a guide must be to lead the suggestion for an issue.',
    type: 'int',
    default: 70,
    min: 50,
    max: 95,
    unit: '%',
    module: 'ai',
  },
  {
    key: 'ai.similar_floor',
    kind: 'value',
    group: 'AI',
    label: 'Similar enough to show',
    description:
      'Anything less alike than this is left out of hints, search and similar issues.',
    type: 'int',
    default: 60,
    min: 40,
    max: 90,
    unit: '%',
    module: 'ai',
  },
  {
    key: 'ai.repeat_match',
    kind: 'value',
    group: 'AI',
    label: 'Issues this alike count as a comeback',
    description:
      'How alike two issues must be to count as a comeback or as already open.',
    type: 'int',
    default: 75,
    min: 50,
    max: 95,
    unit: '%',
    module: 'ai',
  },
  {
    key: 'ai.group_match',
    kind: 'value',
    group: 'AI',
    label: 'Group recurring problems at',
    description:
      'How alike two issues must be to be grouped as a recurring problem.',
    type: 'int',
    default: 80,
    min: 50,
    max: 95,
    unit: '%',
    module: 'ai',
  },
  {
    key: 'ai.manual_runs_per_day',
    kind: 'value',
    group: 'AI',
    label: 'Manual AI runs per person per day',
    description:
      'Suggest again, Suggest for all issues and Draft with AI, counted from midnight in Manila.',
    type: 'int',
    default: 30,
    min: 1,
    max: 500,
    unit: 'runs',
    module: 'ai',
  },
  {
    key: 'ai.pause_after_failures',
    kind: 'value',
    group: 'AI',
    label: 'Pause AI after failures in a row',
    description: 'This many failed calls in a row pauses AI for everyone.',
    type: 'int',
    default: 3,
    min: 1,
    max: 20,
    unit: 'failures',
    module: 'ai',
  },
  {
    key: 'ai.pause_minutes',
    kind: 'value',
    group: 'AI',
    label: 'Pause length',
    description: 'How long AI stays paused before one call tries again.',
    type: 'int',
    default: 5,
    min: 1,
    max: 60,
    unit: 'minutes',
    module: 'ai',
  },
  {
    key: 'ai.usage_log_days',
    kind: 'value',
    group: 'AI',
    label: 'Keep the AI call log',
    description: 'Older AI call records are deleted each night.',
    type: 'int',
    default: 90,
    min: 30,
    max: 365,
    unit: 'days',
    module: 'ai',
  },
  {
    key: 'ai.background_suggestions',
    kind: 'value',
    group: 'AI',
    label: 'Make suggestions in the background',
    description: 'Prepares suggestions when a ticket or its issues change.',
    type: 'boolean',
    default: true,
    module: 'ai',
  },
  {
    key: 'ai.note_tidy',
    kind: 'value',
    group: 'AI',
    label: 'Tidy "What fixed it" notes',
    description:
      'Offers a clearer wording of the note for the checker at sign off.',
    type: 'boolean',
    default: true,
    module: 'ai',
  },
  {
    // Spec 0043, AC-7
    key: 'analytics.min_repairs',
    kind: 'value',
    group: 'Analytics',
    label: 'Repairs before a rate shows',
    description:
      'Closed repairs, issues or shown suggestions needed before Analytics shows a rate or average.',
    type: 'int',
    default: 5,
    min: 3,
    max: 50,
    unit: 'repairs',
    module: 'analytics',
  },
  {
    // Spec 0015, AC-4
    key: 'tickets.require_costs_to_close',
    kind: 'value',
    group: 'Tickets',
    label: 'Require costs before closing',
    description:
      'A ticket cannot be verified and closed until it has costs recorded.',
    type: 'boolean',
    default: false,
  },
  {
    // Spec 0016, AC-8
    key: 'tickets.odometer_jump_warn_km',
    kind: 'value',
    group: 'Tickets',
    label: 'Odometer jump that needs a check',
    description:
      'A new ticket reading this far above the truck’s last reading must be confirmed as right.',
    type: 'int',
    default: 20000,
    min: 1000,
    max: 200000,
    unit: 'km',
  },
  {
    // Spec 0018, AC-4
    key: 'tickets.require_before_photo_to_start',
    kind: 'value',
    group: 'Tickets',
    label: 'Require a before photo to start work',
    description:
      'Work on a ticket cannot start until it has at least one before photo.',
    type: 'boolean',
    default: true,
  },
  {
    // Spec 0018, AC-5
    key: 'tickets.require_after_photo_to_send',
    kind: 'value',
    group: 'Tickets',
    label: 'Require an after photo to send for verification',
    description:
      'A ticket cannot be sent for verification until it has at least one after photo.',
    type: 'boolean',
    default: true,
  },
  {
    // Spec 0018, AC-6
    key: 'tickets.require_after_photo_to_close',
    kind: 'value',
    group: 'Tickets',
    label: 'Require an after photo to close',
    description:
      'A ticket cannot be verified and closed until it has at least one after photo.',
    type: 'boolean',
    default: false,
  },
  {
    // Spec 0018, AC-10
    key: 'tickets.protect_before_photos',
    kind: 'value',
    group: 'Tickets',
    label: 'Protect before photos once work starts',
    description:
      'After work starts, only a Chief Mechanic or Admin can remove a before photo or move it to after.',
    type: 'boolean',
    default: true,
  },
  {
    // Spec 0030, AC-2: calendar hours from creation, nights and Sundays included
    key: 'tickets.due_hours_critical',
    kind: 'value',
    group: 'Due dates',
    label: 'Critical repairs are due within',
    description:
      'Hours from creation for a Critical ticket, unless its issues usually take longer.',
    type: 'int',
    default: 8,
    min: 1,
    max: 720,
    unit: 'hours',
  },
  {
    // Spec 0030, AC-2
    key: 'tickets.due_hours_high',
    kind: 'value',
    group: 'Due dates',
    label: 'High repairs are due within',
    description:
      'Hours from creation for a High ticket, unless its issues usually take longer.',
    type: 'int',
    default: 24,
    min: 1,
    max: 720,
    unit: 'hours',
  },
  {
    // Spec 0030, AC-2
    key: 'tickets.due_hours_medium',
    kind: 'value',
    group: 'Due dates',
    label: 'Medium repairs are due within',
    description:
      'Hours from creation for a Medium ticket, unless its issues usually take longer.',
    type: 'int',
    default: 72,
    min: 1,
    max: 720,
    unit: 'hours',
  },
  {
    // Spec 0030, AC-2
    key: 'tickets.due_hours_low',
    kind: 'value',
    group: 'Due dates',
    label: 'Low repairs are due within',
    description:
      'Hours from creation for a Low ticket, unless its issues usually take longer.',
    type: 'int',
    default: 168,
    min: 1,
    max: 720,
    unit: 'hours',
  },
  {
    // Spec 0030, AC-11: the window is also never more than half the ticket's whole time
    key: 'tickets.due_soon_hours',
    kind: 'value',
    group: 'Due dates',
    label: 'Warn this long before a due date',
    description:
      'An open ticket shows Due soon once less than this is left, or less than half its time, whichever is shorter.',
    type: 'int',
    default: 24,
    min: 1,
    max: 168,
    unit: 'hours',
  },
  {
    // Spec 0044
    key: 'tickets.repeat_repair_days',
    kind: 'value',
    group: 'Tickets',
    label: 'Comeback window',
    description:
      'A problem on the same truck within this many days of a closed repair counts as a comeback.',
    type: 'int',
    default: 30,
    min: 7,
    max: 180,
    unit: 'days',
  },
  {
    // Spec 0017, AC-5
    key: 'uploads.max_file_mb',
    kind: 'value',
    group: 'Files',
    label: 'Largest file',
    description:
      'The biggest photo or document anyone can attach to a ticket. Never more than 25 MB.',
    type: 'int',
    default: 10,
    min: 1,
    max: 25,
    unit: 'MB',
  },
  {
    // Spec 0017, AC-9; relabelled by spec 0018, AC-3
    key: 'uploads.max_vehicle_photos',
    kind: 'value',
    group: 'Files',
    label: 'Before photos per ticket',
    description:
      'How many before photos (how the truck arrived) one ticket can hold.',
    type: 'int',
    default: 5,
    min: 1,
    max: 20,
    unit: 'photos',
  },
  {
    // Spec 0018, AC-3
    key: 'uploads.max_after_photos',
    kind: 'value',
    group: 'Files',
    label: 'After photos per ticket',
    description:
      'How many after photos (proof the fix is done) one ticket can hold.',
    type: 'int',
    default: 10,
    min: 1,
    max: 30,
    unit: 'photos',
  },
  {
    // Spec 0017, AC-9
    key: 'uploads.max_documents',
    kind: 'value',
    group: 'Files',
    label: 'Documents per ticket',
    description:
      'How many receipts and other documents one ticket can hold, together.',
    type: 'int',
    default: 20,
    min: 1,
    max: 100,
    unit: 'documents',
  },
  {
    // Spec 0029 (child 0004), AC-21
    key: 'integration.retryWindowHours',
    kind: 'value',
    group: 'Integration',
    label: 'Keep retrying a message for',
    description:
      'How long VRMS keeps resending a message VMMS or BMS did not take, before it is marked failed for someone to retry.',
    type: 'int',
    default: 24,
    min: 1,
    max: 168,
    unit: 'hours',
  },
  {
    // Spec 0029 (child 0004), AC-23
    key: 'integration.deliveryRetentionDays',
    kind: 'value',
    group: 'Integration',
    label: 'Keep sent messages for',
    description:
      'How long sent and dismissed messages stay on the Deliveries tab. Failed and waiting ones are always kept.',
    type: 'int',
    default: 90,
    min: 7,
    max: 365,
    unit: 'days',
  },
  {
    // Spec 0029 (child 0001), AC-3
    key: 'fleet.reconcileMinutes',
    kind: 'value',
    group: 'Integration',
    label: 'Full truck and garage check every',
    description:
      'How often VRMS reads the whole truck and garage list from VMMS, on top of the change messages VMMS sends.',
    type: 'int',
    default: 60,
    min: 15,
    max: 1440,
    unit: 'minutes',
  },
  {
    // Spec 0029 (child 0005), AC-29
    key: 'repairs.repeatCount',
    kind: 'value',
    group: 'Integration',
    label: 'Recurring issue at this many closed tickets',
    description:
      'How many closed tickets on one truck that share an issue category mark a recurring issue and alert VMMS.',
    type: 'int',
    default: 3,
    min: 2,
    max: 10,
    unit: 'tickets',
  },
  {
    // Spec 0029 (child 0005), AC-29
    key: 'repairs.repeatWindowDays',
    kind: 'value',
    group: 'Integration',
    label: 'Count recurring issues within',
    description:
      'How far back VRMS looks when it counts a truck’s closed tickets for a recurring issue. VMMS hears of each category once in this window.',
    type: 'int',
    default: 90,
    min: 7,
    max: 365,
    unit: 'days',
  },
  {
    // Spec 0038, 0004 AC-41
    key: 'outsource.approvalThreshold',
    kind: 'value',
    group: 'Outsourcing',
    label: 'Outside shop job needs approval from',
    description:
      'An outside shop job whose final cost is at least this much waits for approval before the ticket closes. 0 makes every shop job need approval.',
    type: 'int',
    default: 20000,
    min: 0,
    max: 1000000,
    unit: 'pesos',
  },
  {
    // Spec 0038, 0004 AC-41
    key: 'outsource.overAuthorizedPercent',
    kind: 'value',
    group: 'Outsourcing',
    label: 'Approval needed when over the authorized amount by',
    description:
      'An outside shop job whose final cost is more than this share over its authorized amount waits for approval.',
    type: 'int',
    default: 10,
    min: 0,
    max: 100,
    unit: 'percent',
  },
  // VRMS spec 0031, AC-20, in the notification catalog's order
  emailDefault('ticket.assigned'),
  emailDefault('ticket.unassigned'),
  // Spec 0034, AC-11
  emailDefault('transfer.requested'),
  emailDefault('transfer.approved'),
  emailDefault('transfer.rejected'),
  // Spec 0038, 0004 AC-44 and AC-46
  emailDefault('outsource.approval_needed'),
  emailDefault('outsource.approved'),
  emailDefault('outsource.returned'),
  emailDefault('ticket.sent_back'),
  emailDefault('ticket.verify_requested'),
  emailDefault('ticket.verified'),
  emailDefault('ticket.cancelled'),
  emailDefault('ticket.moved_garage'),
  emailDefault('ticket.status_overridden'),
  emailDefault('ticket.override_verification'),
  emailDefault('ticket.priority_changed'),
  emailDefault('ticket.due_changed'),
  emailDefault('ticket.due_soon'),
  emailDefault('ticket.overdue'),
  emailDefault('referral.received'),
  emailDefault('expedite.received'),
  emailDefault('retirement.requested'),
  emailDefault('retirement.decided'),
  emailDefault('report.ready'),
  emailDefault('report.subscription_paused'),
  emailDefault('knowledge.flag_outcome'),
  emailDefault('timelog.auto_stopped'),
  // Spec 0049, AC-19
  emailDefault('hold.requested'),
  emailDefault('hold.confirmed'),
  emailDefault('hold.rejected'),
  emailDefault('hold.late'),
  emailDefault('person.account_deleted'),
  pushDefault('ticket.assigned'),
  pushDefault('ticket.unassigned'),
  pushDefault('transfer.requested'),
  pushDefault('transfer.approved'),
  pushDefault('transfer.rejected'),
  pushDefault('outsource.approval_needed'),
  pushDefault('outsource.approved'),
  pushDefault('outsource.returned'),
  pushDefault('ticket.sent_back'),
  pushDefault('ticket.verify_requested'),
  pushDefault('ticket.verified'),
  pushDefault('ticket.cancelled'),
  pushDefault('ticket.moved_garage'),
  pushDefault('ticket.status_overridden'),
  pushDefault('ticket.override_verification'),
  pushDefault('ticket.priority_changed'),
  pushDefault('ticket.due_changed'),
  pushDefault('ticket.due_soon'),
  pushDefault('ticket.overdue'),
  pushDefault('referral.received'),
  pushDefault('expedite.received'),
  pushDefault('retirement.requested'),
  pushDefault('retirement.decided'),
  pushDefault('report.ready'),
  pushDefault('report.subscription_paused'),
  pushDefault('knowledge.flag_outcome'),
  pushDefault('timelog.auto_stopped'),
  pushDefault('hold.requested'),
  pushDefault('hold.confirmed'),
  pushDefault('hold.rejected'),
  pushDefault('hold.late'),
  pushDefault('person.account_deleted'),
  {
    // VRMS spec 0031, AC-22
    key: 'notifications.email_delay_minutes',
    kind: 'value',
    group: 'Delivery and history',
    label: 'Wait before emailing',
    description:
      'An email goes out this long after its notification, and only if it is still unread in VRMS.',
    type: 'int',
    default: 10,
    min: 0,
    max: 60,
    unit: 'minutes',
  },
  {
    // VRMS spec 0031, AC-28
    key: 'notifications.read_retention_days',
    kind: 'value',
    group: 'Delivery and history',
    label: 'Keep read notifications for',
    description: 'Read notifications older than this leave the bell for good.',
    type: 'int',
    default: 90,
    min: 7,
    max: 365,
    unit: 'days',
  },
  {
    // VRMS spec 0031, AC-28
    key: 'notifications.unread_retention_days',
    kind: 'value',
    group: 'Delivery and history',
    label: 'Keep unread notifications for',
    description:
      'Unread notifications older than this leave the bell for good.',
    type: 'int',
    default: 180,
    min: 30,
    max: 365,
    unit: 'days',
  },
  {
    // VRMS spec 0041, AC-36
    key: 'reports.subscription_hour',
    kind: 'value',
    group: 'Delivery and history',
    label: 'Send subscribed reports at',
    description:
      'The hour, Philippine time, that daily, weekly, monthly and yearly reports go out.',
    type: 'int',
    default: 7,
    min: 0,
    max: 23,
    unit: 'hour',
  },
  // VRMS spec 0039: the mechanic time log. Times are minutes after midnight, Philippine time
  {
    key: 'timelog.shift_start',
    kind: 'value',
    group: 'Time log',
    label: 'Shift starts',
    description:
      'The earliest time the phone offers to start a forgotten clock from, every day.',
    type: 'time',
    default: 420,
    min: 0,
    max: 1435,
    step: 5,
  },
  {
    key: 'timelog.shift_end',
    kind: 'value',
    group: 'Time log',
    label: 'Shift ends',
    description: 'A clock still running at this time stops itself.',
    type: 'time',
    default: 1020,
    min: 0,
    max: 1435,
    step: 5,
  },
  {
    key: 'timelog.overtime_max_hours',
    kind: 'value',
    group: 'Time log',
    label: 'Longest overtime clock',
    description:
      'A clock started after the shift ends stops itself after this long.',
    type: 'int',
    default: 3,
    min: 1,
    max: 12,
    unit: 'hours',
  },
  {
    key: 'timelog.backdate_max_minutes',
    kind: 'value',
    group: 'Time log',
    label: 'Furthest a start can be backdated',
    description: 'How far back a mechanic can start a forgotten clock from.',
    type: 'int',
    default: 120,
    min: 15,
    max: 240,
    unit: 'minutes',
  },
  {
    key: 'timelog.usual_time_flag_percent',
    kind: 'value',
    group: 'Time log',
    label: 'Flag hours far from the usual time',
    description:
      "At verify, typed hours this far above or below the known fix's usual time are flagged.",
    type: 'int',
    default: 50,
    min: 10,
    max: 200,
    unit: 'percent',
  },
  {
    key: 'timelog.entered_gap_flag_percent',
    kind: 'value',
    group: 'Time log',
    label: 'Flag hours far from the logged time',
    description:
      'At verify, typed hours this far from the logged time are flagged and left out of the usual time.',
    type: 'int',
    default: 25,
    min: 5,
    max: 100,
    unit: 'percent',
  },
  // VRMS spec 0047, AC-24
  {
    key: 'dashboard.signoff_wait_hours',
    kind: 'value',
    group: 'Tickets',
    label: 'Wait for sign off before it shows in Need you',
    description:
      'Hours a repair waits for sign off before it appears in Need you for users who work in every garage.',
    type: 'int',
    default: 24,
    min: 1,
    max: 168,
    unit: 'hours',
  },
  // VRMS spec 0049, AC-15: the two hold flags, read on request, never stored
  {
    key: 'tickets.hold_confirm_hours',
    kind: 'value',
    group: 'Tickets',
    label: 'Hold waits for confirmation',
    description:
      'Hours a hold may wait for the Chief to confirm it before it is flagged in Need you.',
    type: 'int',
    default: 24,
    min: 1,
    max: 168,
    unit: 'hours',
  },
  {
    key: 'tickets.hold_max_days',
    kind: 'value',
    group: 'Tickets',
    label: 'On hold too long after',
    description:
      'Days a ticket may stay on hold, from the start of its hold, before it shows as On hold too long.',
    type: 'int',
    default: 7,
    min: 1,
    max: 60,
    unit: 'days',
  },
  {
    key: 'dashboard.phone_app_url',
    kind: 'value',
    group: 'Mechanic dashboard',
    label: 'Phone app download link',
    description:
      'Link encoded as a QR code on the mechanic dashboard; leave empty to hide the phone app card.',
    type: 'url',
    default:
      'https://github.com/Capstone-WeLinc/welinc-mobile-vrms_vmms/releases/latest/download/welinc-garage.apk',
    allowEmpty: true,
  },
] as const satisfies readonly SettingEntry[];

export type SettingKey = (typeof SETTINGS_CATALOG)[number]['key'];

/** The typed value of a key: boolean, string for a url, or number for an int/time. */
export type SettingValueOf<K extends SettingKey> = Extract<
  (typeof SETTINGS_CATALOG)[number],
  { key: K }
>['type'] extends 'boolean'
  ? boolean
  : Extract<(typeof SETTINGS_CATALOG)[number], { key: K }>['type'] extends 'url'
    ? string
    : number;

export function moduleKey(name: ModuleName): `module.${ModuleName}` {
  return `module.${name}`;
}

const BY_KEY = new Map<string, SettingEntry>(
  SETTINGS_CATALOG.map((entry) => [entry.key, entry]),
);

export function settingEntry(key: string): SettingEntry | undefined {
  return BY_KEY.get(key);
}

/** Why a value breaks its entry's rules, or null when it is valid (AC-6). */
export function valueProblem(
  entry: SettingEntry,
  value: unknown,
): string | null {
  if (entry.type === 'boolean') {
    return typeof value === 'boolean' ? null : 'must be true or false';
  }
  if (entry.type === 'url') {
    if (typeof value !== 'string') return 'must be a string';
    if (value === '') {
      return entry.allowEmpty ? null : 'must not be empty';
    }
    if (value !== value.trim() || value.length > 500) {
      return 'must be an http or https URL at most 500 characters';
    }
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return 'must be an http or https URL';
      }
      return null;
    } catch {
      return 'must be an http or https URL';
    }
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 'must be a number';
  }
  if (!Number.isInteger(value)) return 'must be a whole number';
  if (value < entry.min || value > entry.max) {
    return `must be between ${entry.min} and ${entry.max}`;
  }
  if (entry.type === 'time' && value % entry.step !== 0) {
    return `must be in steps of ${entry.step} minutes`;
  }
  return null;
}
