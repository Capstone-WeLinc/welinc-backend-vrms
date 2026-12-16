import { readFileSync } from 'fs';
import { join } from 'path';
import {
  AUDIT_ACTIONS,
  AUDIT_CATEGORY,
  type AuditAction,
  auditData,
  toAuditEvent,
} from './audit-events';

// Spec 0021, AC-6: every ticket action that exists today writes its audit row. This is the list
// of every ticket changing service method, the actions it writes, and the test that drives the
// method and asserts that action. Adding a method or a written type means adding a line here;
// a type nobody writes (other than the reserved ones) fails the build.

const MODULES = join(__dirname, '..');

type Entry = {
  method: string;
  file: string;
  writes: AuditAction[];
  /** The spec file that calls the method and asserts the action. */
  provedBy: string;
};

const COVERAGE: Entry[] = [
  // Spec 0049, AC-26: the hold routes, and the hold a move out of On hold ends. Their status and
  // due date rows come from applyStatusMove and setDueAt (holds.db.spec.ts drives them whole)
  {
    method: 'start',
    file: 'vrms/holds/holds.service.ts',
    writes: ['HOLD_STARTED'],
    provedBy: 'vrms/holds/holds.service.spec.ts',
  },
  // Spec 0049, AC-18: hold parts become cost lines under the costs save's rows
  {
    method: 'add',
    file: 'vrms/holds/hold-parts.service.ts',
    writes: ['COST_UPDATE', 'LOCKED'],
    provedBy: 'vrms/holds/hold-parts.service.spec.ts',
  },
  {
    method: 'confirm',
    file: 'vrms/holds/holds.service.ts',
    writes: ['HOLD_CONFIRMED'],
    provedBy: 'vrms/holds/holds.service.spec.ts',
  },
  {
    method: 'reject',
    file: 'vrms/holds/holds.service.ts',
    writes: ['HOLD_REJECTED'],
    provedBy: 'vrms/holds/holds.service.spec.ts',
  },
  {
    method: 'resume',
    file: 'vrms/holds/holds.service.ts',
    writes: ['HOLD_ENDED'],
    provedBy: 'vrms/holds/holds.service.spec.ts',
  },
  {
    method: 'changeDate',
    file: 'vrms/holds/holds.service.ts',
    writes: ['HOLD_DATE_CHANGED'],
    provedBy: 'vrms/holds/holds.service.spec.ts',
  },
  {
    method: 'endHoldWithMove',
    file: 'vrms/holds/hold-writes.ts',
    writes: ['HOLD_ENDED', 'TICKET_EDITED'],
    provedBy: 'vrms/holds/hold-writes.spec.ts',
  },
  {
    // Spec 0044, AC-34: a publish moves an untouched copy
    method: 'switchUntouchedCopies',
    file: 'knowledge/knowledge-switch.ts',
    writes: ['KNOWLEDGE_UPDATED'],
    provedBy: 'knowledge/knowledge-switch.spec.ts',
  },
  {
    // Spec 0045, AC-15: about no ticket
    method: 'export',
    file: 'vrms/audit-log/audit-log-export.service.ts',
    writes: ['AUDIT_EXPORTED'],
    provedBy: 'vrms/audit-log/audit-log-export.service.spec.ts',
  },
  {
    // Spec 0041, AC-39: about no ticket
    method: 'handle',
    file: 'reports/report-subscriptions.job.ts',
    writes: ['REPORT_SENT'],
    provedBy: 'reports/report-subscriptions.job.spec.ts',
  },
  {
    // Spec 0041, AC-30: about no ticket
    method: 'create',
    file: 'reports/saved-reports.service.ts',
    writes: ['SAVED_REPORT_CREATED'],
    provedBy: 'reports/saved-reports.service.spec.ts',
  },
  {
    // Spec 0041, AC-30: about no ticket
    method: 'update',
    file: 'reports/saved-reports.service.ts',
    writes: [
      'SAVED_REPORT_UPDATED',
      'SAVED_REPORT_SHARED',
      'SAVED_REPORT_UNSHARED',
    ],
    provedBy: 'reports/saved-reports.service.spec.ts',
  },
  {
    // Spec 0041, AC-30: about no ticket
    method: 'remove',
    file: 'reports/saved-reports.service.ts',
    writes: ['SAVED_REPORT_DELETED'],
    provedBy: 'reports/saved-reports.service.spec.ts',
  },
  {
    // Spec 0041, AC-25: about no ticket
    method: 'export',
    file: 'reports/report-export.service.ts',
    writes: ['REPORT_EXPORTED'],
    provedBy: 'reports/report-export.service.spec.ts',
  },
  {
    // Spec 0040, AC-4: about a mechanic, not a ticket
    method: 'setGarage',
    file: 'vrms/mechanic-work.service.ts',
    writes: ['MECHANIC_GARAGE_CHANGED'],
    provedBy: 'vrms/mechanic-garage.spec.ts',
  },
  {
    // Spec 0046, AC-10: about the garages a person handles, not a ticket
    method: 'setGarages',
    file: 'vrms/directory/people-copy.ts',
    writes: ['PERSON_GARAGES_CHANGED'],
    provedBy: 'vrms/person-garages.spec.ts',
  },
  {
    method: 'create',
    file: 'vrms/repairs.service.ts',
    writes: ['CREATED', 'MECHANIC_ASSIGNED'],
    provedBy: 'vrms/repairs.knowledge.spec.ts',
  },
  {
    // Spec 0029, AC-8: a ticket opened from a VMMS referral
    method: 'create',
    file: 'vrms/repairs.service.ts',
    writes: ['REFERRAL_OPENED_TICKET'],
    provedBy: 'vrms/repairs.referral.spec.ts',
  },
  {
    // Spec 0052, AC-45: a driver added or reactivated by saving the new ticket
    method: 'create',
    file: 'vrms/repairs.service.ts',
    writes: ['DRIVER_ADDED'],
    provedBy: 'vrms/repairs.referral.spec.ts',
  },
  {
    method: 'updateStatus',
    file: 'vrms/repairs.service.ts',
    writes: ['STATUS_CHANGE'],
    provedBy: 'vrms/repairs.status.spec.ts',
  },
  {
    // The relocking save through the status endpoint
    method: 'saveUnlocked',
    file: 'vrms/repairs.service.ts',
    writes: ['COST_UPDATE', 'TICKET_EDITED', 'LOCKED'],
    provedBy: 'vrms/repairs.status.spec.ts',
  },
  {
    method: 'updateCosts',
    file: 'vrms/repairs.service.ts',
    writes: ['COST_UPDATE', 'LOCKED'],
    provedBy: 'vrms/repairs.status.spec.ts',
  },
  {
    method: 'unlockTicket',
    file: 'vrms/repairs.service.ts',
    writes: ['UNLOCK'],
    provedBy: 'vrms/repairs.status.spec.ts',
  },
  {
    method: 'linkKnowledge',
    file: 'vrms/repairs.service.ts',
    writes: ['KNOWLEDGE_LINK'],
    provedBy: 'vrms/repairs.knowledge.spec.ts',
  },
  {
    method: 'checkStep',
    file: 'vrms/repairs.service.ts',
    writes: ['STEP_CHECKED', 'STEP_UNCHECKED'],
    provedBy: 'vrms/repairs.steps.spec.ts',
  },
  {
    // Spec 0035 child 0002, AC-43: a verifier's check of one issue
    method: 'review',
    file: 'vrms/issue-reviews.service.ts',
    writes: ['ISSUE_REVIEWED'],
    provedBy: 'vrms/issue-reviews.service.spec.ts',
  },
  {
    // Spec 0042, AC-22: the verifier's pick on a fix note
    method: 'choose',
    file: 'vrms/fix-note.service.ts',
    writes: ['FIX_NOTE_CHECKED'],
    provedBy: 'vrms/fix-note.service.spec.ts',
  },
  {
    // Spec 0023: one row per changed step of a checklist save
    method: 'save',
    file: 'vrms/checklist-edits.service.ts',
    writes: ['STEP_REMOVED', 'STEP_EDITED', 'STEP_MOVED', 'STEP_ADDED'],
    provedBy: 'vrms/checklist-edits.service.spec.ts',
  },
  {
    method: 'editDetails',
    file: 'vrms/ticket-edits.service.ts',
    writes: ['TICKET_EDITED'],
    provedBy: 'vrms/ticket-edits.spec.ts',
  },
  {
    method: 'setMechanics',
    file: 'vrms/ticket-edits.service.ts',
    writes: ['MECHANIC_ASSIGNED', 'MECHANIC_UNASSIGNED'],
    provedBy: 'vrms/ticket-edits.spec.ts',
  },
  {
    method: 'addIssue',
    file: 'vrms/ticket-edits.service.ts',
    writes: ['ISSUE_ADDED'],
    provedBy: 'vrms/ticket-edits.spec.ts',
  },
  {
    method: 'editIssue',
    file: 'vrms/ticket-edits.service.ts',
    writes: ['ISSUE_EDITED'],
    provedBy: 'vrms/ticket-edits.spec.ts',
  },
  {
    method: 'removeIssue',
    file: 'vrms/ticket-edits.service.ts',
    writes: ['ISSUE_REMOVED'],
    provedBy: 'vrms/ticket-edits.spec.ts',
  },
  {
    // The unassign when a mechanic is deactivated or loses their VRMS role
    method: 'release',
    file: 'vrms/mechanic-work.service.ts',
    writes: ['MECHANIC_UNASSIGNED'],
    provedBy: 'vrms/mechanic-work.service.spec.ts',
  },
  {
    method: 'upload',
    file: 'attachments/attachments.service.ts',
    writes: ['ATTACHMENT_ADDED'],
    provedBy: 'attachments/attachments.service.spec.ts',
  },
  {
    method: 'remove',
    file: 'attachments/attachments.service.ts',
    writes: ['ATTACHMENT_REMOVED'],
    provedBy: 'attachments/attachments.service.spec.ts',
  },
  {
    method: 'move',
    file: 'attachments/attachments.service.ts',
    writes: ['ATTACHMENT_MOVED'],
    provedBy: 'attachments/attachments.service.spec.ts',
  },
  // Spec 0029, AC-9, AC-10 and AC-22: decisions on VMMS referrals and on failed deliveries
  {
    method: 'addToTicket',
    file: 'vrms/referral-decisions.service.ts',
    writes: ['REFERRAL_ADDED', 'ISSUE_ADDED'],
    provedBy: 'vrms/referral-decisions.service.spec.ts',
  },
  {
    // Spec 0052, AC-24: in create, Add to ticket and the photo copier
    method: 'linkReferralPhotos',
    file: 'attachments/referral-photo-link.ts',
    writes: ['REFERRAL_PHOTOS_ADDED'],
    provedBy: 'attachments/referral-photo-link.spec.ts',
  },
  {
    method: 'reject',
    file: 'vrms/referral-decisions.service.ts',
    writes: ['REFERRAL_REJECTED'],
    provedBy: 'vrms/referral-decisions.service.spec.ts',
  },
  {
    method: 'retry',
    file: 'integrations/deliveries/deliveries.service.ts',
    writes: ['DELIVERY_RETRIED'],
    provedBy: 'integrations/deliveries/deliveries.service.spec.ts',
  },
  {
    method: 'dismiss',
    file: 'integrations/deliveries/deliveries.service.ts',
    writes: ['DELIVERY_DISMISSED'],
    provedBy: 'integrations/deliveries/deliveries.service.spec.ts',
  },
  // Spec 0029 (child 0003), AC-18, AC-19 and AC-25: BMS expedite requests and the due date
  {
    method: 'receive',
    file: 'integrations/bms/expedite-intake.service.ts',
    writes: ['EXPEDITE_REQUESTED'],
    provedBy: 'integrations/bms/expedite-intake.service.spec.ts',
  },
  {
    method: 'accept',
    file: 'vrms/expedite-decisions.service.ts',
    writes: ['EXPEDITE_ACCEPTED', 'TICKET_EDITED'],
    provedBy: 'vrms/expedite-decisions.service.spec.ts',
  },
  {
    method: 'decline',
    file: 'vrms/expedite-decisions.service.ts',
    writes: ['EXPEDITE_DECLINED'],
    provedBy: 'vrms/expedite-decisions.service.spec.ts',
  },
  {
    method: 'declineWaitingExpedites',
    file: 'integrations/bms/expedite-answers.ts',
    writes: ['EXPEDITE_DECLINED'],
    provedBy: 'integrations/bms/expedite-answers.spec.ts',
  },
  {
    method: 'setDueAt',
    file: 'integrations/bms/set-due-at.ts',
    writes: ['TICKET_EDITED'],
    provedBy: 'integrations/bms/set-due-at.spec.ts',
  },
  // Spec 0029 (child 0005), AC-28: a beyond repair close asks VMMS to retire the truck
  {
    method: 'requestRetirement',
    file: 'integrations/retirement-requests.ts',
    writes: ['RETIREMENT_REQUESTED'],
    provedBy: 'integrations/retirement-requests.spec.ts',
  },
  {
    // Route 16: VMMS's answer, and the follow up ticket a decline opens
    method: 'decide',
    file: 'integrations/retirement-decisions/retirement-decisions.service.ts',
    writes: ['RETIREMENT_APPROVED', 'RETIREMENT_DECLINED'],
    provedBy:
      'integrations/retirement-decisions/retirement-decisions.service.spec.ts',
  },
  // Spec 0038: outside shop jobs
  {
    method: 'send',
    file: 'vrms/outsourcing/outsourcing.service.ts',
    writes: ['OUTSOURCE_SENT'],
    provedBy: 'vrms/outsourcing/outsourcing.service.spec.ts',
  },
  {
    // 0002 AC-24: the job order, through AttachmentsService.storeGeneratedFile
    method: 'storeJobOrder',
    file: 'vrms/outsourcing/outsourcing.service.ts',
    writes: ['JOB_ORDER_CREATED'],
    provedBy: 'vrms/outsourcing/outsourcing.service.spec.ts',
  },
  {
    // Spec 0039, AC-17: by System
    method: 'run',
    file: 'vrms/time-log/time-log-stop.job.ts',
    writes: ['TIME_AUTO_STOPPED'],
    provedBy: 'vrms/time-log/time-log-stop.job.spec.ts',
  },
  {
    // Spec 0039, AC-27
    method: 'add',
    file: 'vrms/time-log/time-corrections.service.ts',
    writes: ['TIME_ADDED'],
    provedBy: 'vrms/time-log/time-corrections.service.spec.ts',
  },
  {
    // Spec 0039, AC-27
    method: 'correct',
    file: 'vrms/time-log/time-corrections.service.ts',
    writes: ['TIME_CORRECTED'],
    provedBy: 'vrms/time-log/time-corrections.service.spec.ts',
  },
  {
    // Spec 0039, AC-27
    method: 'stop',
    file: 'vrms/time-log/time-corrections.service.ts',
    writes: ['TIME_STOPPED'],
    provedBy: 'vrms/time-log/time-corrections.service.spec.ts',
  },
  {
    // Spec 0039, AC-27
    method: 'remove',
    file: 'vrms/time-log/time-corrections.service.ts',
    writes: ['TIME_REMOVED'],
    provedBy: 'vrms/time-log/time-corrections.service.spec.ts',
  },
];

/** Types nothing writes today: reserved for features 33 and 30, and spec 0003's backfill. */
const NOT_WRITTEN: AuditAction[] = [
  'STATUS_OVERRIDE',
  'TRANSFER_REQUESTED',
  'TRANSFER_APPROVED',
  'TRANSFER_DECLINED',
  'TRANSFER_CANCELLED',
  'GARAGE_CHANGE',
  // Spec 0038: written as each outside shop milestone lands
  'OUTSOURCE_CLOSE_SUBMITTED',
  'OUTSOURCE_APPROVED',
  'OUTSOURCE_RETURNED',
  'OUTSOURCE_BROUGHT_BACK',
];

const read = (file: string) => readFileSync(join(MODULES, file), 'utf8');

describe('audit coverage (spec 0021, AC-6)', () => {
  it('every event type is written by a listed method, or is one nothing writes yet', () => {
    const written = new Set(COVERAGE.flatMap((e) => e.writes));
    const missing = AUDIT_ACTIONS.filter(
      (a) => !written.has(a) && !NOT_WRITTEN.includes(a),
    );
    expect(missing).toEqual([]);
    // And a reserved type someone starts writing must leave NOT_WRITTEN
    expect(NOT_WRITTEN.filter((a) => written.has(a))).toEqual([]);
  });

  it.each(COVERAGE.map((e) => [`${e.file} ${e.method}`, e]))(
    '%s exists and its test asserts every action it writes',
    (_name, entry) => {
      const { method, file, writes, provedBy } = entry;
      expect(read(file)).toMatch(
        // A class method, or an exported function (spec 0029's writers that run inside a
        // caller's transaction)
        new RegExp(
          `\\n(  (private )?(async )?|export (async )?function )${method}\\(`,
        ),
      );
      const proof = read(provedBy);
      for (const action of writes) {
        expect({ action, found: proof.includes(`'${action}'`) }).toEqual({
          action,
          found: true,
        });
      }
    },
  );

  it('every row carries ticket id, type, actor, time, changes and note, or SYSTEM with no actor', () => {
    const now = new Date('2026-11-04T00:00:00.000Z');
    const actor = {
      sub: '00000000-0000-4000-8000-000000000002',
      email: 'vrms.admin@welinc.com',
      name: 'Victor Ramos',
      roles: [{ role: 'ADMIN', system: 'VRMS' }],
      system: 'VRMS',
    };
    const data = auditData(
      actor,
      { action: 'LOCKED', changes: [], note: null },
      now,
    );
    expect(data).toEqual({
      actorUserId: actor.sub,
      actorName: 'Victor Ramos',
      actorEmail: actor.email,
      actorRole: 'ADMIN',
      action: 'LOCKED',
      changes: [],
      note: null,
      createdAt: now,
    });

    const row = {
      id: '00000000-0000-4000-8000-0000000000ee',
      action: 'MECHANIC_UNASSIGNED',
      actorUserId: null,
      actorName: null,
      actorEmail: null,
      actorRole: 'SYSTEM',
      changes: [],
      note: 'Account deactivated',
      createdAt: now,
      repairTicket: { id: 't1', repairNumber: 'REP-1' },
    };
    expect(toAuditEvent(row)).toMatchObject({
      actor: null,
      category: AUDIT_CATEGORY.MECHANIC_UNASSIGNED,
      ticket: { id: 't1' },
    });
    // AC-8: a stored action outside the catalog reads as category null
    expect(toAuditEvent({ ...row, action: 'OLD_THING' }).category).toBeNull();
    // Spec 0029, AC-25: a row from another system names it
    expect(
      toAuditEvent({ ...row, action: 'EXPEDITE_REQUESTED', actorName: 'BMS' })
        .actor,
    ).toEqual({ id: null, name: 'BMS', email: null, role: 'SYSTEM' });
  });
});
