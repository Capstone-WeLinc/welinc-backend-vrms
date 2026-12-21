import { actorRoleName } from '../../notifications/actor-role-name';
import { findReport } from '../../reports/report-registry';
import { codeLabel, manilaWall } from '../../reports/writers/format';
import {
  type AuditAction,
  type AuditCategory,
  type AuditChange,
  auditCatalog,
  systemLabel,
} from '../audit-events';

// Spec 0045, Wording: the one place that decides how a stored change reads. The table, the panel
// and the CSV all use these answers, so the screen and the file can't word a change differently.
// Pure: nothing here reads a database.

export type ValueKind = 'text' | 'status' | 'money' | 'code' | 'datetime';

/** status: the raw code; money: "4850.00"; datetime: ISO; text: already in words. */
export type Value = { kind: ValueKind; value: string };

export type Tone = 'strong' | 'flag' | 'quiet';

export type Summary = {
  lead: string;
  tone: Tone;
  before: Value | null;
  after: Value | null;
  more: number;
};

export type FieldLine = {
  label: string;
  before: Value | null;
  after: Value | null;
};

/** The apostrophe the copy uses. */
const APOSTROPHE = '\u2019';

export const CATEGORY_LABELS: Record<AuditCategory, string> = {
  STATUS: 'Status',
  ASSIGNMENT: 'Assignment',
  EDITS: 'Edits',
  COSTS: 'Costs',
  FILES: 'Files',
  CHECKLIST: 'Checklist',
  KNOWLEDGE: 'Guides',
  REPORTS: 'Reports',
};

/** A Record over the union, so a new action without a title doesn't compile. */
export const ACTION_TITLES: Record<AuditAction, string> = {
  // Status
  CREATED: 'Ticket created',
  STATUS_CHANGE: 'Status changed',
  STATUS_OVERRIDE: 'Status overridden',
  // Spec 0049, AC-26
  HOLD_STARTED: 'Put on hold',
  HOLD_CONFIRMED: 'Hold confirmed',
  HOLD_REJECTED: 'Hold rejected',
  HOLD_ENDED: 'Hold ended',
  HOLD_DATE_CHANGED: 'Hold date changed',
  UNLOCK: 'Ticket unlocked',
  LOCKED: 'Ticket locked again',
  ISSUE_REVIEWED: 'Issue checked',
  FIX_NOTE_CHECKED: 'Fix note checked',
  REFERRAL_OPENED_TICKET: 'Opened from a VMMMS referral',
  REFERRAL_ADDED: 'VMMMS referral added',
  REFERRAL_REJECTED: 'VMMMS referral sent back',
  EXPEDITE_REQUESTED: 'Expedite requested',
  EXPEDITE_ACCEPTED: 'Expedite accepted',
  EXPEDITE_DECLINED: 'Expedite declined',
  RETIREMENT_REQUESTED: 'Retirement requested',
  RETIREMENT_APPROVED: 'Retirement approved',
  RETIREMENT_DECLINED: 'Retirement declined',
  OUTSOURCE_SENT: 'Sent to outside shop',
  JOB_ORDER_CREATED: 'Job order printed',
  OUTSOURCE_CLOSE_SUBMITTED: 'Shop job closed',
  OUTSOURCE_APPROVED: 'Shop cost approved',
  OUTSOURCE_RETURNED: 'Shop job returned',
  OUTSOURCE_BROUGHT_BACK: 'Brought back in house',
  DELIVERY_RETRIED: 'Message retried',
  DELIVERY_DISMISSED: 'Message dismissed',
  // Assignment
  MECHANIC_ASSIGNED: 'Mechanic assigned',
  MECHANIC_UNASSIGNED: 'Mechanic removed',
  MECHANIC_GARAGE_CHANGED: 'Home garage changed',
  PERSON_GARAGES_CHANGED: 'Garages changed',
  TRANSFER_REQUESTED: 'Handoff requested',
  TRANSFER_APPROVED: 'Handoff approved',
  TRANSFER_DECLINED: 'Handoff rejected',
  TRANSFER_CANCELLED: 'Handoff closed',
  // Edits and Costs
  TICKET_EDITED: 'Ticket edited',
  DRIVER_ADDED: 'Driver added',
  ISSUE_ADDED: 'Issue added',
  ISSUE_EDITED: 'Issue edited',
  ISSUE_REMOVED: 'Issue removed',
  GARAGE_CHANGE: 'Ticket garage changed',
  COST_UPDATE: 'Costs updated',
  // Files
  ATTACHMENT_ADDED: 'File added',
  ATTACHMENT_REMOVED: 'File removed',
  ATTACHMENT_MOVED: 'Photo moved',
  REFERRAL_PHOTOS_ADDED: 'VMMMS photos added',
  // Checklist
  STEP_CHECKED: 'Step ticked',
  STEP_UNCHECKED: 'Step unticked',
  STEP_ADDED: 'Step added',
  STEP_REMOVED: 'Step removed',
  STEP_EDITED: 'Step reworded',
  STEP_MOVED: 'Step moved',
  TIME_AUTO_STOPPED: 'Clock stopped by itself',
  TIME_STOPPED: 'Clock stopped',
  TIME_CORRECTED: 'Time changed',
  TIME_ADDED: 'Time added',
  TIME_REMOVED: 'Time removed',
  // Guides
  KNOWLEDGE_LINK: 'Guide changed',
  KNOWLEDGE_UPDATED: 'Guide updated',
  // Reports
  REPORT_EXPORTED: 'Report exported',
  REPORT_SENT: 'Report sent',
  SAVED_REPORT_CREATED: 'Report saved',
  SAVED_REPORT_UPDATED: 'Saved report updated',
  SAVED_REPORT_SHARED: 'Saved report shared',
  SAVED_REPORT_UNSHARED: 'Saved report unshared',
  SAVED_REPORT_DELETED: 'Saved report deleted',
  AUDIT_EXPORTED: 'Audit log exported',
};

/** An action outside the list (an old one) reads as its code in words. */
export function titleOf(action: string): string {
  return Object.hasOwn(ACTION_TITLES, action)
    ? ACTION_TITLES[action as AuditAction]
    : codeLabel(action);
}

// ── Runs (Run rule) ─────────────────────────────────────────────────────────

/** The checklist actions that fold into runs, with the verb a run's title ends in. */
export const RUN_STEP_VERBS: Partial<Record<AuditAction, string>> = {
  STEP_CHECKED: 'ticked',
  STEP_UNCHECKED: 'unticked',
  STEP_ADDED: 'added',
  STEP_REMOVED: 'removed',
  STEP_EDITED: 'reworded',
  STEP_MOVED: 'moved',
};
export const RUN_STEP_ACTIONS = Object.keys(RUN_STEP_VERBS) as AuditAction[];

/** An added photo folds into a run only for these kinds; documents never group. */
export const RUN_PHOTO_KINDS = ['VEHICLE_PHOTO', 'PROOF'] as const;

function changeOf(changes: readonly AuditChange[], field: string) {
  return changes.find((c) => c.field === field);
}

/** The pure twin of `busy()` in audit-log-sql.ts. */
export function isBusy(action: string, changes: readonly AuditChange[]) {
  if (Object.hasOwn(RUN_STEP_VERBS, action)) return true;
  if (action !== 'ATTACHMENT_ADDED') return false;
  const kind = changeOf(changes, 'kind')?.after;
  return (RUN_PHOTO_KINDS as readonly (string | null | undefined)[]).includes(
    kind,
  );
}

/** "9 steps ticked", "1 step ticked", "3 photos added". */
export function runTitle(action: string, count: number): string {
  if (action === 'ATTACHMENT_ADDED') {
    return `${count} ${count === 1 ? 'photo' : 'photos'} added`;
  }
  const verb = RUN_STEP_VERBS[action as AuditAction] ?? 'changed';
  return `${count} ${count === 1 ? 'step' : 'steps'} ${verb}`;
}

/** The title of a row, or of a run when it is busy (Runs use the count as title). */
export function rowTitle(
  action: string,
  changes: readonly AuditChange[],
  count: number,
): string {
  return isBusy(action, changes) ? runTitle(action, count) : titleOf(action);
}

// ── Values ──────────────────────────────────────────────────────────────────

const text = (value: string | null): Value | null =>
  value === null ? null : { kind: 'text', value };

/** A stored time as ISO, or the stored text when it isn't a time. */
function isoOf(value: string): string {
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? value : at.toISOString();
}

/** The garage names in `personGarages` are joined with ", " (personGaragesEvent). */
const splitNames = (value: string | null) =>
  value ? value.split(', ').filter(Boolean) : [];

/** The file name of a stored "Receipt: bolts.pdf", without its label. */
export function stripFileLabel(name: string): string {
  return name.replace(/^[^:]*: /, '');
}

/** An issue's stored "[System] rootCause: text" without its leading "[System] ". */
export function stripIssueSystem(description: string): string {
  return description.replace(/^\[[^\]]*\] /, '');
}

const PHOTO_GROUP: Record<string, string> = {
  VEHICLE_PHOTO: 'Before',
  PROOF: 'After',
};

const photoGroup = (value: string | null): Value | null =>
  value === null ? null : text(PHOTO_GROUP[value] ?? codeLabel(value));

const REVIEW_MARK: Record<string, string> = {
  GOOD: 'Looks good',
  NOT_FIXED: 'Not fixed',
};

/** What a delivery kind is called in a sentence (the stored `delivery` is "VMMS REPAIR_EVENT"). */
export const DELIVERY_KIND_WORDS: Record<string, string> = {
  REPAIR_EVENT: 'Repair event',
  REFERRAL_REJECTED: 'Referral sent back',
  REPAIR_UPDATE: 'Repair update',
  EXPEDITE_ANSWER: 'Expedite answer',
  NOTIFICATION_EMAIL: 'Notification email',
  RETIREMENT_REQUEST: 'Retirement request',
  // Spec 0029's count alert, not a comeback
  REPEAT_REPAIR: 'Recurring issue',
  REGISTER_REQUEST: 'Register request',
  NOTIFICATION_PUSH: 'Phone notification',
};

/** "VMMS REPAIR_EVENT" as "Repair event to VMMMS". */
export function deliveryWords(stored: string): string {
  const [target, kind] = stored.split(' ');
  if (!kind) return codeLabel(stored);
  const what = DELIVERY_KIND_WORDS[kind] ?? codeLabel(kind);
  return target === 'VMMS' || target === 'BMS'
    ? `${what} to ${systemLabel(target)}`
    : what;
}

function reportTitle(key: string): string {
  return findReport(key)?.title ?? codeLabel(key);
}

// ── Fields (the panel and the CSV) ──────────────────────────────────────────

type How =
  | 'status'
  | 'money'
  | 'datetime'
  | 'code'
  | 'label'
  | 'text'
  | 'lump'
  | 'unlock'
  | 'delivery'
  | 'report'
  | 'file'
  | 'group'
  | 'hidden';

const FIELDS: Record<string, [label: string, how: How]> = {
  repairStatus: ['Status', 'status'],
  partsCost: ['Parts', 'money'],
  laborCost: ['Labor', 'money'],
  outsourcedCost: ['Outside shop', 'money'],
  shopFinalCost: ['Shop' + APOSTROPHE + 's final cost', 'money'],
  totalCost: ['Total', 'money'],
  isLumpSum: ['Pricing', 'lump'],
  isUnlocked: ['Ticket', 'unlock'],
  dueAt: ['Due date', 'datetime'],
  startedAt: ['Start', 'datetime'],
  endedAt: ['End', 'datetime'],
  sentAt: ['Sent', 'datetime'],
  expectedAt: ['Expected back', 'datetime'],
  returnedAt: ['Returned', 'datetime'],
  checkedAt: ['Ticked', 'datetime'],
  priority: ['Priority', 'label'],
  accountType: ['Account', 'label'],
  reviewMark: ['Check', 'label'],
  retirement: ['Retirement', 'label'],
  approvalRule: ['Approval', 'label'],
  cancelCause: ['Closed because', 'label'],
  fixNoteChoice: ['Choice', 'label'],
  frequency: ['How often', 'label'],
  mechanic: ['Mechanic', 'text'],
  requester: ['Asked by', 'text'],
  suggestedMechanic: ['Suggested mechanic', 'text'],
  checkedBy: ['Ticked by', 'text'],
  garage: ['Garage', 'text'],
  mechanicGarage: ['Home garage', 'text'],
  personGarages: ['Garages', 'text'],
  issue: ['Issue', 'text'],
  description: ['Issue', 'text'],
  system: ['System', 'text'],
  resolutionNote: ['What fixed it', 'text'],
  fixNoteChecked: ['What fixed it', 'text'],
  knowledgeEntry: ['Guide', 'text'],
  knowledgeVersion: ['Guide version', 'text'],
  referral: ['Referral', 'code'],
  photos: ['Photos', 'text'],
  expedite: ['Job order', 'code'],
  jobOrder: ['Job order', 'code'],
  followUpTicket: ['New ticket', 'code'],
  step: ['Step', 'text'],
  text: ['Step', 'text'],
  position: ['Position', 'text'],
  attachment: ['File', 'file'],
  delivery: ['Message', 'delivery'],
  report: ['Report', 'report'],
  savedReportName: ['Saved report', 'text'],
  driver: ['Driver', 'text'],
  odometer: ['Odometer', 'text'],
  corporation: ['Corporation', 'text'],
  remarks: ['Remarks', 'text'],
  cancellationReason: ['Cancel reason', 'text'],
  transferReason: ['Handoff reason', 'text'],
  // Spec 0049, AC-26
  holdReason: ['Hold reason', 'text'],
  holdParts: ['Parts', 'text'],
  holdDecision: ['Decision', 'label'],
  endCause: ['Ended because', 'label'],
  outsourceReason: ['Reason sent', 'text'],
  shop: ['Shop', 'text'],
  reviewNote: ['Note', 'text'],
  format: ['File type', 'text'],
  filters: ['Filters', 'text'],
  columns: ['Columns', 'text'],
  rows: ['Rows', 'text'],
  fileName: ['File', 'text'],
  outcome: ['Result', 'text'],
  period: ['Dates', 'text'],
  recipients: ['Sent to', 'text'],
  // Extras that ride in `changes` and are never shown
  issueId: ['', 'hidden'],
  stepId: ['', 'hidden'],
  attachmentId: ['', 'hidden'],
  outsourcedJobId: ['', 'hidden'],
  savedReportId: ['', 'hidden'],
  personGarageIds: ['', 'hidden'],
  query: ['', 'hidden'],
  checked: ['', 'hidden'],
};

/** A saved report's changed fields that hold stored JSON, which the panel can't show. */
const SAVED_REPORT_JSON = ['description', 'filters', 'columns', 'sort'];
const SAVED_REPORT_LABELS: Record<string, string> = {
  name: 'Name',
  description: 'Description',
  filters: 'Filters',
  columns: 'Columns',
  sort: 'Sort',
};

/** "referenceNumber" as "Reference number". */
function nameInWords(field: string): string {
  const words = field
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function read(
  how: How,
  field: string,
  raw: string | null,
  side: 'before' | 'after',
): Value | null {
  if (raw === null) return null;
  switch (how) {
    case 'status':
      return { kind: 'status', value: raw };
    case 'money':
      return { kind: 'money', value: raw };
    case 'datetime':
      return { kind: 'datetime', value: isoOf(raw) };
    case 'code':
      // A referral that was waiting has no earlier state worth showing
      return side === 'before' && raw === 'WAITING'
        ? null
        : { kind: 'code', value: raw };
    case 'label':
      return text(
        field === 'reviewMark' && REVIEW_MARK[raw]
          ? REVIEW_MARK[raw]
          : codeLabel(raw),
      );
    case 'lump':
      return text(raw === 'true' ? 'Lump sum' : 'Itemized');
    case 'unlock':
      return text(raw === 'true' ? 'Unlocked' : 'Locked');
    case 'delivery':
      return text(deliveryWords(raw));
    case 'report':
      return text(reportTitle(raw));
    case 'file':
      return text(stripFileLabel(raw));
    case 'group':
      return photoGroup(raw);
    default:
      return text(raw);
  }
}

/** The garage rows name whom they are about under `person` and `mechanic`; the panel's About shows it. */
function isAboutField(action: string, field: string) {
  return (
    (action === 'PERSON_GARAGES_CHANGED' && field === 'person') ||
    (action === 'MECHANIC_GARAGE_CHANGED' && field === 'mechanic')
  );
}

/** The panel's fields and the CSV's "What changed", from the stored changes. */
export function fieldLines(
  action: string,
  changes: readonly AuditChange[],
): FieldLine[] {
  const lines: FieldLine[] = [];
  const renamed = changeOf(changes, 'name') !== undefined;
  for (const change of changes) {
    const { field } = change;
    if (isAboutField(action, field)) continue;
    let line: FieldLine | null = null;

    if (action === 'SAVED_REPORT_UPDATED' && field in SAVED_REPORT_LABELS) {
      line = SAVED_REPORT_JSON.includes(field)
        ? {
            label: SAVED_REPORT_LABELS[field],
            before: null,
            after: text('Changed'),
          }
        : {
            label: SAVED_REPORT_LABELS[field],
            before: text(change.before),
            after: text(change.after),
          };
    } else if (
      action === 'SAVED_REPORT_UPDATED' &&
      field === 'savedReportName'
    ) {
      // The changed name is already shown, before and after
      if (!renamed) {
        line = {
          label: 'Saved report',
          before: null,
          after: text(change.after),
        };
      }
    } else if (field === 'kind') {
      // Only a moved photo shows its group; every other action carries it as an extra
      if (action === 'ATTACHMENT_MOVED') {
        line = {
          label: 'Group',
          before: photoGroup(change.before),
          after: photoGroup(change.after),
        };
      }
    } else {
      const known = Object.hasOwn(FIELDS, field) ? FIELDS[field] : null;
      if (known && known[1] === 'hidden') continue;
      const [label, how] = known ?? [nameInWords(field), 'text'];
      const cut = (v: Value | null) =>
        known || !v ? v : { ...v, value: v.value.slice(0, 200) };
      line = {
        label,
        before: cut(read(how, field, change.before, 'before')),
        after: cut(read(how, field, change.after, 'after')),
      };
    }
    if (line && (line.before || line.after)) lines.push(line);
  }
  return lines;
}

/** Whom a person row is about (the panel's About), or null. */
export function aboutOf(
  action: string,
  changes: readonly AuditChange[],
): string | null {
  const field =
    action === 'PERSON_GARAGES_CHANGED'
      ? 'person'
      : action === 'MECHANIC_GARAGE_CHANGED'
        ? 'mechanic'
        : null;
  if (!field) return null;
  const change = changeOf(changes, field);
  return change?.after ?? change?.before ?? null;
}

// ── Summary (the What changed cell) ─────────────────────────────────────────

const none = (): Value => ({ kind: 'text', value: 'None' });

/** A value that was cleared shows "None" as its after; with no before only the after shows. */
function pair(
  before: Value | null,
  after: Value | null,
): Pick<Summary, 'before' | 'after'> {
  if (!before && !after) return { before: null, after: null };
  return { before, after: after ?? none() };
}

const COST_ORDER = [
  'partsCost',
  'laborCost',
  'outsourcedCost',
  'shopFinalCost',
  'totalCost',
  'isLumpSum',
] as const;
const COST_LEADS: Record<(typeof COST_ORDER)[number], string> = {
  partsCost: 'Parts cost',
  laborCost: 'Labor cost',
  outsourcedCost: 'Outside shop',
  shopFinalCost: 'Shop' + APOSTROPHE + 's final cost',
  totalCost: 'Total cost',
  isLumpSum: 'Pricing',
};

/** "Added Marikina", "Removed Pulilan" or "Added Marikina, removed Pulilan". */
export function garagesChangeWords(
  before: string | null,
  after: string | null,
): string | null {
  const was = splitNames(before);
  const now = splitNames(after);
  const added = now.filter((name) => !was.includes(name));
  const removed = was.filter((name) => !now.includes(name));
  const parts = [
    ...(added.length > 0 ? [`Added ${added.join(', ')}`] : []),
    ...(removed.length > 0 ? [`removed ${removed.join(', ')}`] : []),
  ];
  if (parts.length === 0) return null;
  const joined = parts.join(', ');
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}

/** The names one mechanics or issue row carries: afters when added, befores when removed. */
const namesOf = (changes: readonly AuditChange[], field: string) =>
  changes
    .filter((c) => c.field === field)
    .map((c) => c.after ?? c.before)
    .filter((name): name is string => !!name);

const TIME_ACTIONS = [
  'TIME_AUTO_STOPPED',
  'TIME_STOPPED',
  'TIME_CORRECTED',
  'TIME_ADDED',
  'TIME_REMOVED',
];
const CODE_FIELD: Record<string, string> = {
  REFERRAL_OPENED_TICKET: 'referral',
  REFERRAL_ADDED: 'referral',
  REFERRAL_REJECTED: 'referral',
  EXPEDITE_REQUESTED: 'expedite',
  JOB_ORDER_CREATED: 'jobOrder',
};

function summarize(action: string, changes: readonly AuditChange[]): Summary {
  const title = titleOf(action);
  const plain = (
    tone: Tone = 'strong',
    after: Value | null = null,
    before: Value | null = null,
    more = 0,
  ): Summary => ({
    lead: title,
    tone,
    ...(after || before ? pair(before, after) : { before: null, after: null }),
    more,
  });
  const valueOf = (field: string, side: 'before' | 'after') => {
    const change = changeOf(changes, field);
    if (!change) return null;
    const how = Object.hasOwn(FIELDS, field) ? FIELDS[field][1] : 'text';
    return read(how, field, change[side], side);
  };
  const afterOnly = (value: Value | null) => plain('strong', value);

  switch (action) {
    case 'STATUS_CHANGE':
      return {
        lead: 'Status',
        tone: 'strong',
        ...pair(
          valueOf('repairStatus', 'before'),
          valueOf('repairStatus', 'after'),
        ),
        more: 0,
      };
    case 'STATUS_OVERRIDE':
      return {
        lead: title,
        tone: 'flag',
        ...pair(
          valueOf('repairStatus', 'before'),
          valueOf('repairStatus', 'after'),
        ),
        more: 0,
      };
    case 'UNLOCK':
      return plain('flag');
    case 'COST_UPDATE': {
      const present = COST_ORDER.filter((f) => changeOf(changes, f));
      const first = present[0];
      if (!first) return plain();
      return {
        lead: COST_LEADS[first],
        tone: 'strong',
        ...pair(valueOf(first, 'before'), valueOf(first, 'after')),
        more: present.filter((f) => f !== first && f !== 'totalCost').length,
      };
    }
    case 'TICKET_EDITED': {
      const lines = fieldLines(action, changes);
      if (lines.length === 0) return plain();
      return {
        lead: lines[0].label,
        tone: 'strong',
        ...pair(lines[0].before, lines[0].after),
        more: lines.length - 1,
      };
    }
    case 'GARAGE_CHANGE':
      return {
        lead: 'Moved',
        tone: 'strong',
        ...pair(valueOf('garage', 'before'), valueOf('garage', 'after')),
        more: 0,
      };
    case 'MECHANIC_GARAGE_CHANGED': {
      const who = aboutOf(action, changes);
      return {
        lead: who ? `${who}${APOSTROPHE}s home garage` : title,
        tone: 'strong',
        ...pair(
          valueOf('mechanicGarage', 'before'),
          valueOf('mechanicGarage', 'after'),
        ),
        more: 0,
      };
    }
    case 'PERSON_GARAGES_CHANGED': {
      const who = aboutOf(action, changes);
      const words = garagesChangeWords(
        changeOf(changes, 'personGarages')?.before ?? null,
        changeOf(changes, 'personGarages')?.after ?? null,
      );
      return {
        lead: who ? `${who}${APOSTROPHE}s garages` : title,
        tone: 'strong',
        before: null,
        after: text(words),
        more: 0,
      };
    }
    case 'TRANSFER_APPROVED':
      return {
        ...plain(),
        ...pair(valueOf('mechanic', 'before'), valueOf('mechanic', 'after')),
      };
    case 'KNOWLEDGE_LINK':
      return {
        ...plain(),
        ...pair(
          valueOf('knowledgeEntry', 'before'),
          valueOf('knowledgeEntry', 'after'),
        ),
      };
    case 'KNOWLEDGE_UPDATED':
      return {
        ...plain(),
        ...pair(
          valueOf('knowledgeVersion', 'before'),
          valueOf('knowledgeVersion', 'after'),
        ),
      };
    case 'MECHANIC_ASSIGNED':
    case 'MECHANIC_UNASSIGNED': {
      const names = namesOf(changes, 'mechanic');
      return plain(
        'strong',
        names.length > 0 ? text(names[0]) : null,
        null,
        Math.max(names.length - 1, 0),
      );
    }
    // Spec 0049: the reason a hold was placed, and the date it moved to
    case 'HOLD_STARTED':
      return afterOnly(valueOf('holdReason', 'after'));
    case 'HOLD_DATE_CHANGED':
      return {
        ...plain(),
        ...pair(
          valueOf('expectedAt', 'before'),
          valueOf('expectedAt', 'after'),
        ),
      };
    case 'HOLD_ENDED':
      return afterOnly(valueOf('endCause', 'after'));
    case 'HOLD_CONFIRMED':
    case 'HOLD_REJECTED':
    case 'TRANSFER_REQUESTED':
    case 'TRANSFER_DECLINED':
    case 'TRANSFER_CANCELLED': {
      const [name] = namesOf(changes, 'requester');
      return afterOnly(name ? text(name) : null);
    }
    case 'ISSUE_ADDED':
    case 'ISSUE_REMOVED':
    case 'ISSUE_EDITED': {
      const change =
        changeOf(changes, 'issue') ?? changeOf(changes, 'description');
      const issue = change?.after ?? change?.before ?? null;
      return afterOnly(issue ? text(stripIssueSystem(issue)) : null);
    }
    case 'ISSUE_REVIEWED': {
      const mark = changeOf(changes, 'reviewMark')?.after ?? null;
      return afterOnly(
        text(
          mark === null ? 'Cleared' : (REVIEW_MARK[mark] ?? codeLabel(mark)),
        ),
      );
    }
    case 'ATTACHMENT_ADDED':
    case 'ATTACHMENT_REMOVED': {
      const change = changeOf(changes, 'attachment');
      const name = change?.after ?? change?.before ?? null;
      return afterOnly(name ? text(stripFileLabel(name)) : null);
    }
    // Spec 0052, AC-24: "3 photos from VMMS", then the work order
    case 'REFERRAL_PHOTOS_ADDED': {
      const count = Number(changeOf(changes, 'photos')?.after ?? 0);
      return {
        ...afterOnly(valueOf('referral', 'after')),
        lead: `${count} ${count === 1 ? 'photo' : 'photos'} from VMMMS`,
      };
    }
    case 'ATTACHMENT_MOVED':
      return {
        ...plain(),
        ...pair(
          photoGroup(changeOf(changes, 'kind')?.before ?? null),
          photoGroup(changeOf(changes, 'kind')?.after ?? null),
        ),
      };
    case 'OUTSOURCE_SENT':
      return afterOnly(valueOf('shop', 'after'));
    default:
  }

  if (TIME_ACTIONS.includes(action))
    return afterOnly(valueOf('mechanic', 'after'));
  if (action in CODE_FIELD)
    return afterOnly(valueOf(CODE_FIELD[action], 'after'));
  if (action === 'DELIVERY_RETRIED' || action === 'DELIVERY_DISMISSED') {
    return afterOnly(valueOf('delivery', 'after'));
  }
  if (action.startsWith('REPORT_') || action.startsWith('SAVED_REPORT_')) {
    const saved = changeOf(changes, 'savedReportName')?.after;
    const report = changeOf(changes, 'report')?.after;
    const name = saved ?? (report ? reportTitle(report) : null);
    return afterOnly(name ? text(name) : null);
  }
  return plain();
}

/** The What changed cell. A run (`runCount` set) reads as its count, quiet. */
export function summaryOf(
  action: string,
  changes: readonly AuditChange[],
  runCount?: number,
): Summary {
  if (isBusy(action, changes)) {
    const title = runTitle(action, runCount ?? 1);
    return {
      lead: title,
      // A removal is worth checking, so it stays strong
      tone: action === 'STEP_REMOVED' ? 'strong' : 'quiet',
      before: null,
      after: null,
      more: 0,
    };
  }
  return summarize(action, changes);
}

// ── Run items and the file ──────────────────────────────────────────────────

/** One row of a run, as the panel lists it. */
export function itemText(
  action: string,
  changes: readonly AuditChange[],
): string {
  const after = (field: string) => changeOf(changes, field)?.after ?? null;
  const before = (field: string) => changeOf(changes, field)?.before ?? null;
  switch (action) {
    case 'STEP_CHECKED':
    case 'STEP_UNCHECKED':
      return after('step') ?? '';
    case 'STEP_ADDED':
      return `${after('position') ?? ''}. ${after('text') ?? ''}`.trim();
    case 'STEP_REMOVED':
      return `${before('position') ?? ''}. ${before('text') ?? ''}`.trim();
    case 'STEP_EDITED':
      return `${before('text') ?? ''} to ${after('text') ?? ''}`;
    case 'STEP_MOVED':
      return `${after('text') ?? ''}, step ${before('position') ?? ''} to step ${after('position') ?? ''}`;
    case 'ATTACHMENT_ADDED': {
      const name = after('attachment');
      return name ? stripFileLabel(name) : '';
    }
    default:
      return '';
  }
}

const peso = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const manilaMinute = (iso: string) =>
  manilaWall(iso).toISOString().slice(0, 16).replace('T', ' ');

/** A value as plain text, for the file: the same words the screen shows. */
export function valueText(value: Value): string {
  switch (value.kind) {
    case 'status':
      return codeLabel(value.value);
    case 'money': {
      const amount = Number(value.value);
      return Number.isNaN(amount)
        ? value.value
        : `\u20B1${peso.format(amount)}`;
    }
    case 'datetime':
      return Number.isNaN(new Date(value.value).getTime())
        ? value.value
        : manilaMinute(value.value);
    default:
      return value.value;
  }
}

/** The CSV's What changed: "Status: In progress to Closed; Parts: ₱100.00 to ₱120.00". */
export function whatChanged(
  action: string,
  changes: readonly AuditChange[],
): string {
  if (isBusy(action, changes)) return itemText(action, changes);
  return fieldLines(action, changes)
    .map((line) => {
      const after = line.after ? valueText(line.after) : 'None';
      return line.before
        ? `${line.label}: ${valueText(line.before)} to ${after}`
        : `${line.label}: ${after}`;
    })
    .join('; ');
}

/** The Role column: the role in words, blank for a source that isn't a person. */
export function roleWords(role: string | null): string {
  return role ? actorRoleName([role]) : '';
}

// ── Choices ─────────────────────────────────────────────────────────────────

/** Field groups: what a row's `changes` can be filtered on. */
export const FIELD_GROUPS: Record<
  string,
  { label: string; names: string[]; only?: AuditAction[] }
> = {
  status: { label: 'Status', names: ['repairStatus'] },
  cost: {
    label: 'Cost (any)',
    names: [
      'partsCost',
      'laborCost',
      'outsourcedCost',
      'shopFinalCost',
      'totalCost',
      'isLumpSum',
    ],
  },
  due: { label: 'Due date', names: ['dueAt'] },
  priority: { label: 'Priority', names: ['priority'] },
  mechanic: {
    label: 'Mechanic',
    names: ['mechanic'],
    only: ['MECHANIC_ASSIGNED', 'MECHANIC_UNASSIGNED', 'TRANSFER_APPROVED'],
  },
  garage: {
    label: 'Garage',
    names: ['garage', 'mechanicGarage', 'personGarages'],
  },
  issue: { label: 'Issue', names: ['issue', 'description', 'system'] },
  guide: { label: 'Guide', names: ['knowledgeEntry', 'knowledgeVersion'] },
};

/** `choices.fields`: the field groups, without Cost when costs are hidden (AC-16). */
export function fieldChoices(canViewCosts: boolean) {
  return Object.entries(FIELD_GROUPS)
    .filter(([key]) => canViewCosts || key !== 'cost')
    .map(([key, group]) => ({ key, label: group.label }));
}

/** `choices.changes`: the catalog with its labels (AC-8). */
export function changeChoices(canViewCosts: boolean) {
  return auditCatalog(canViewCosts).map(({ category, types }) => ({
    category,
    label: CATEGORY_LABELS[category],
    types: types.map((type) => ({ type, label: ACTION_TITLES[type] })),
  }));
}
