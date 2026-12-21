import { ExpediteRequestView } from './dto/expedite-decisions.dto';
import { TransferRequestView } from './dto/transfer-requests.dto';
import { OutsourcedJobState } from '@prisma/client';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * VRMS spec 0026, AC-5: the reply shapes of the four ticket routes, read from
 * `RepairsService.formatTicket` and `present`. The AC-6 tests in
 * `src/openapi/ticket-replies.spec.ts` keep them in step with what the controller sends.
 */

const STATUSES = [
  'OPEN',
  'ASSIGNED',
  'IN_PROGRESS',
  'ON_HOLD',
  'FOR_VERIFICATION',
  'OUTSOURCED',
  'PENDING_APPROVAL',
  'CLOSED',
  'CANCELLED',
];

export class TicketKnowledgeEntryView {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty()
  categoryId!: string;

  @ApiProperty({ enum: ['DRAFT', 'ACTIVE', 'INACTIVE'] })
  status!: string;

  @ApiProperty({ type: String, nullable: true })
  safetyNotes!: string | null;

  @ApiProperty({ type: [String], description: 'Part names, in entry order' })
  parts!: string[];

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Hours past repairs took; null until enough closed tickets',
  })
  typicalHours!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  estimatedHours!: number | null;
}

export class TicketStepView {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  position!: number;

  @ApiProperty()
  text!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  checkedAt!: string | null;

  @ApiProperty({ type: String, nullable: true })
  checkedByEmail!: string | null;

  @ApiProperty({ enum: ['KNOWN_FIX', 'ADDED'] })
  origin!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  editedAt!: string | null;
}

export class IssueFixNoteView {
  @ApiProperty({ type: String, nullable: true })
  original!: string | null;

  @ApiProperty({ type: String, nullable: true })
  tidy!: string | null;

  @ApiProperty({
    enum: [
      'NONE',
      'WAITING',
      'READY',
      'USED',
      'EDITED',
      'ORIGINAL_KEPT',
      'FAILED',
    ],
  })
  tidyState!: string;

  @ApiProperty({ type: String, nullable: true })
  checked!: string | null;

  @ApiProperty({ type: () => IssueReviewerView, nullable: true })
  checkedBy!: IssueReviewerView | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  checkedAt!: string | null;
}

export class TicketIssueView {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  description!: string;

  @ApiProperty({ type: String, nullable: true })
  categoryId!: string | null;

  @ApiProperty({ type: String, nullable: true })
  categoryName!: string | null;

  @ApiProperty({
    type: TicketKnowledgeEntryView,
    nullable: true,
    description: 'The linked known fix; null when none is linked',
  })
  knowledgeEntry!: TicketKnowledgeEntryView | null;

  @ApiProperty({
    description: 'The checklist lock the Edit steps dialog sends back',
  })
  checklistVersion!: number;

  @ApiProperty({ type: [TicketStepView] })
  steps!: TicketStepView[];

  @ApiProperty({ type: String, nullable: true })
  resolutionNote!: string | null;

  @ApiProperty({ type: Number, nullable: true })
  hoursSpent!: number | null;

  @ApiProperty({ type: Boolean, nullable: true })
  followedKnownFix!: boolean | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  resolvedAt!: string | null;

  @ApiProperty({
    type: () => IssueReviewView,
    nullable: true,
    description:
      "Spec 0035 child 0002: the verifier's check of this issue; null when unmarked",
  })
  review!: IssueReviewView | null;

  @ApiProperty({
    type: () => IssueFixNoteView,
    description:
      'Spec 0042, AC-22: the "What fixed it" note, its tidy and the verifier\'s check',
  })
  fixNote!: IssueFixNoteView;
}

export class IssueReviewerView {
  @ApiProperty({ type: String, nullable: true })
  id!: string | null;

  @ApiProperty({ type: String, nullable: true })
  name!: string | null;
}

export class IssueReviewView {
  @ApiProperty({ enum: ['GOOD', 'NOT_FIXED'] })
  mark!: 'GOOD' | 'NOT_FIXED';

  @ApiProperty({ type: String, nullable: true })
  note!: string | null;

  @ApiProperty({ type: IssueReviewerView })
  by!: IssueReviewerView;

  @ApiProperty({ type: String, format: 'date-time' })
  at!: string;
}

/** Spec 0042, AC-22: the answer to PUT /vrms/repairs/:id/issues/:issueId/fix-note. */
export class IssueFixNoteResultView {
  @ApiProperty()
  issueId!: string;

  @ApiProperty({ type: IssueFixNoteView })
  fixNote!: IssueFixNoteView;
}

/** Spec 0035 child 0002: the answer to PUT /vrms/repairs/:id/issues/:issueId/review. */
export class IssueReviewResultView {
  @ApiProperty()
  issueId!: string;

  @ApiProperty({ type: IssueReviewView, nullable: true })
  review!: IssueReviewView | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    description: "The ticket's updatedAt, unchanged by a mark",
  })
  updatedAt!: string;
}

export class TicketMechanicView {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({
    type: Object,
    nullable: true,
    description:
      "The mechanic's home garage (spec 0046, AC-15), null when none",
  })
  homeGarage!: { id: string; name: string } | null;
}

export class TicketPartView {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  description!: string;

  @ApiProperty()
  unitCost!: number;

  @ApiProperty()
  quantity!: number;

  @ApiProperty()
  subtotal!: number;

  @ApiProperty({
    type: String,
    nullable: true,
    format: 'uuid',
    description:
      'Spec 0051: the Parts list value; null when typed and not on the list',
  })
  partId!: string | null;
}

/** What the caller may do on this ticket, so the web app never guesses. */
export class TicketAbilitiesView {
  @ApiProperty()
  work!: boolean;

  @ApiProperty()
  administer!: boolean;

  @ApiProperty({ description: 'False on a ticket the caller is assigned to' })
  verify!: boolean;

  @ApiProperty()
  editCosts!: boolean;

  @ApiProperty()
  unlock!: boolean;

  @ApiProperty()
  assign!: boolean;

  @ApiProperty()
  edit!: boolean;

  @ApiProperty()
  editChecklist!: boolean;

  @ApiProperty({
    description:
      'Spec 0035 child 0002: may mark issues Good or Not fixed (verify, while For verification)',
  })
  reviewIssues!: boolean;

  @ApiProperty({
    description:
      'Spec 0030: may change or reset the due date (open tickets only).',
  })
  editDueDate!: boolean;

  @ApiProperty({
    description:
      'Spec 0038, 0002 AC-15: may send it to an outside shop (ticket.outsource, a sendable status).',
  })
  outsource!: boolean;

  @ApiProperty({
    description:
      'Spec 0038, 0002 AC-29: may bring it back in house (ticket.outsource, status Outsourced).',
  })
  bringBack!: boolean;

  @ApiPropertyOptional({
    description:
      'Spec 0038, 0003 AC-39: may correct the outside shop cost in the costs save (a closed shop job, the ticket unlocked, ticket.costs.edit and ticket.outsource.costs). Single ticket answers only.',
  })
  editShopCost?: boolean;
}

/** One ticket as a list row. */
/** Spec 0029 (child 0005), AC-28: a ticket linked through a declined retirement. */
export class TicketLinkView {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'REP-20261203-K7Q2' })
  repairNumber!: string;
}

/** AC-28: the retirement request a beyond repair close sent, and VMMS's answer. */
export class TicketRetirementView {
  @ApiProperty({ enum: ['WAITING', 'APPROVED', 'DECLINED', 'CANCELLED'] })
  status!: 'WAITING' | 'APPROVED' | 'DECLINED' | 'CANCELLED';

  @ApiProperty({ description: 'Why the verifier closed it as beyond repair' })
  reason!: string;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'What fixing the truck would cost, in pesos, when given',
  })
  estimatedRepairCost!: number | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: "VMMS's reason when declined, the Admin's when cancelled",
  })
  decisionReason!: string | null;

  @ApiProperty({ type: String, nullable: true, format: 'date-time' })
  decidedAt!: string | null;
}

/** Spec 0049, AC-20: the open hold on a list row. */
export class HoldShortView {
  @ApiProperty() reasonName!: string;
  @ApiProperty({ format: 'date-time' }) startedAt!: string;
  @ApiProperty({ format: 'date-time' }) expectedAt!: string;
  @ApiProperty({ enum: ['PENDING', 'CONFIRMED', 'REJECTED'] })
  decision!: string;
  @ApiProperty({ description: 'Past its expected date (AC-14)' })
  late!: boolean;
}

export class HoldPartView {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty() quantity!: number;
  @ApiProperty({ type: String, nullable: true }) supplier!: string | null;
  @ApiProperty({ type: String, nullable: true, format: 'uuid' })
  partId!: string | null;
}

/** Spec 0049: the open hold on the single ticket answer, with what the caller may do. */
export class HoldDetailView extends HoldShortView {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: String, nullable: true }) reasonCode!: string | null;
  @ApiProperty({ type: String, nullable: true }) note!: string | null;
  @ApiProperty() requestedByName!: string;
  @ApiProperty({ type: [HoldPartView] }) parts!: HoldPartView[];
  @ApiProperty({ description: 'Confirm and Reject (AC-9)' })
  canConfirm!: boolean;
  @ApiProperty({ description: 'Resume (AC-10)' }) canResume!: boolean;
  @ApiProperty({ description: 'Change date (AC-13)' })
  canChangeDate!: boolean;
}

/** Spec 0049, AC-17: an ended hold nobody decided, for approvers. */
export class HoldToDecideView {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() reasonName!: string;
  @ApiProperty({ format: 'date-time' }) startedAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  endedAt!: string | null;
  @ApiProperty() requestedByName!: string;
}

export class TicketView {
  @ApiProperty()
  id!: string;

  @ApiProperty({ example: 'REP-20261116-A1B2' })
  repairNumber!: string;

  @ApiProperty({ enum: STATUSES })
  status!: string;

  @ApiProperty()
  vehiclePlate!: string;

  @ApiProperty()
  vehicleModel!: string;

  @ApiProperty({ format: 'uuid', description: "VRMS's own vehicle id" })
  vehicleId!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Null on a ticket opened from a VMMS referral (spec 0029, AC-12)',
  })
  driverName!: string | null;

  @ApiProperty({ type: String, nullable: true })
  driverId!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The VMMS work order number when the ticket was opened from a VMMS referral (spec 0029, AC-12)',
  })
  fromVmmsWorkOrder!: string | null;

  @ApiProperty({
    enum: ['INSPECTION', 'FUEL_ANOMALY'],
    nullable: true,
    description:
      'What the VMMS referral the ticket was opened from came from (spec 0029 child 0005, AC-30)',
  })
  fromVmmsSource!: 'INSPECTION' | 'FUEL_ANOMALY' | null;

  @ApiProperty({ type: TicketRetirementView, nullable: true })
  retirement!: TicketRetirementView | null;

  @ApiProperty({
    type: TicketLinkView,
    nullable: true,
    description:
      'The ticket this one follows, after VMMS declined retiring the truck',
  })
  previousTicket!: TicketLinkView | null;

  @ApiProperty({
    type: TicketLinkView,
    nullable: true,
    description: 'The ticket opened after VMMS declined retiring the truck',
  })
  followUpTicket!: TicketLinkView | null;

  @ApiProperty({
    description:
      'An open ticket whose truck VMMS removed (inactive in the fleet copy); worked out on read (spec 0029, AC-35)',
  })
  truckRemoved!: boolean;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      "The outside shop's name from VMMS's list, set on the move to Outsourced (spec 0029, AC-36)",
  })
  outsideShopName!: string | null;

  @ApiProperty({ description: 'The garage name' })
  garageLocation!: string;

  @ApiProperty({ description: 'The ticket garage (spec 0046, AC-15)' })
  garage!: { id: string; name: string };

  @ApiProperty()
  odometerReading!: number;

  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'The reading asked for at the close, sent to VMMS on COMPLETED (spec 0029 child 0005, AC-31)',
  })
  closingOdometer!: number | null;

  @ApiProperty({
    enum: ['REPAIRED', 'BEYOND_REPAIR'],
    description: 'How the close ended (spec 0029 child 0005, AC-28)',
  })
  closeOutcome!: 'REPAIRED' | 'BEYOND_REPAIR';

  @ApiProperty({
    description:
      'The close made an issue category reach the repeat count (spec 0029 child 0005, AC-29)',
  })
  isRepeatRepair!: boolean;

  @ApiProperty({ enum: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] })
  priority!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  dueAt!: string | null;

  @ApiProperty({
    enum: ['PRIORITY', 'ISSUE_TYPE', 'MANUAL', 'OUTSOURCE'],
    nullable: true,
  })
  dueAtSource!: string | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'When the ticket turns Due soon (spec 0030, AC-11); null when it is closed, cancelled or has no due date.',
  })
  dueSoonAt!: string | null;

  @ApiProperty({ type: String, nullable: true })
  reportedByName!: string | null;

  @ApiProperty({
    enum: ['ONLINE', 'CORPORATE'],
    nullable: true,
    description: 'Null on tickets made before it was stored',
  })
  accountType!: string | null;

  @ApiProperty({ type: String, nullable: true })
  corporation!: string | null;

  @ApiProperty({ type: String, nullable: true })
  verifiedByName!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  verifiedAt!: string | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'The last edit after create; null until someone edits',
  })
  editedAt!: string | null;

  @ApiProperty({ type: String, nullable: true })
  editedByName!: string | null;

  @ApiProperty({ description: 'Every issue description, joined with commas' })
  issueDescription!: string;

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ format: 'date-time' })
  updatedAt!: string;

  @ApiProperty({ format: 'date-time' })
  lastActivityAt!: string;

  @ApiProperty({ format: 'date-time' })
  statusChangedAt!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  closedAt!: string | null;

  @ApiProperty({ type: String, nullable: true })
  cancellationReason!: string | null;

  @ApiProperty({
    description: 'Whether a finished ticket is unlocked for editing',
  })
  isUnlocked!: boolean;

  @ApiProperty({ type: String, nullable: true })
  remarks!: string | null;

  @ApiProperty({ type: [TicketIssueView] })
  issues!: TicketIssueView[];

  @ApiProperty({ type: [TicketMechanicView] })
  mechanics!: TicketMechanicView[];

  @ApiProperty()
  mechanicCount!: number;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Null when not recorded or when the caller may not read costs',
  })
  partsCost!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  laborCost!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  totalCost!: number | null;

  @ApiProperty({ description: 'An open ticket with a deactivated mechanic' })
  hasInactiveMechanic!: boolean;

  @ApiProperty({
    description: 'In progress or on hold with no active mechanic',
  })
  needsMechanic!: boolean;

  @ApiProperty({
    description: 'A transfer request waits on it (spec 0034, AC-4)',
  })
  transferPending!: boolean;

  @ApiProperty({
    type: HoldShortView,
    nullable: true,
    description: 'The open hold, while On hold (spec 0049, AC-20)',
  })
  hold!: HoldShortView | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'Pending approval rows only: who closed the shop job, so approvers leave out their own (spec 0038, 0004 AC-47)',
  })
  outsourceClosedByUserId!: string | null;

  @ApiPropertyOptional({
    description:
      'Only with withChanged=true: someone else changed the ticket since this person last opened it (spec 0037, AC-15)',
  })
  changedSinceSeen?: boolean;

  @ApiProperty({ type: TicketAbilitiesView })
  can!: TicketAbilitiesView;

  @ApiPropertyOptional({
    description: 'Only for a caller who may read the total cost',
  })
  isLumpSum?: boolean;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    description:
      'What the outside shops charged, part of the total (spec 0038, AC-6). Only for a caller who may read the total cost',
  })
  outsourcedCost?: number | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Only for a caller who may read the total cost',
  })
  unlockReason?: string | null;

  @ApiPropertyOptional({
    description: 'Only for a caller who may read the total cost',
  })
  driverIsVerified?: boolean;

  @ApiPropertyOptional({
    type: [TicketPartView],
    description: 'Only for a caller who may read the total cost',
  })
  repairParts?: TicketPartView[];
}

/** `GET /vrms/repairs`: open tickets in the caller's scope. */
/** VRMS spec 0035, AC-36: a ticket as list answers carry it. */
export class TicketListRow extends TicketView {
  @ApiProperty({
    description: 'How many times it was sent back from For verification',
  })
  sendBackCount!: number;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Null unless For verification',
  })
  afterPhotoCount!: number | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      "The newest After photo's signed thumbnail link; null unless For verification",
  })
  afterPhotoThumbUrl!: string | null;
}

export class TicketListResponse {
  @ApiProperty({ type: [TicketListRow] })
  data!: TicketListRow[];

  @ApiProperty({ description: 'Every matching ticket, across all pages' })
  total!: number;
}

/** A status move the caller may make now. */
export class TicketMoveView {
  @ApiProperty({ enum: STATUSES })
  to!: string;

  @ApiProperty()
  label!: string;

  @ApiProperty({ enum: ['forward', 'back', 'cancel'] })
  kind!: string;

  @ApiProperty({
    enum: ['resolutions', 'remarks', 'cancellationReason', 'costs'],
    nullable: true,
    description: 'What the move dialog must ask for; null when nothing',
  })
  needs!: string | null;

  @ApiProperty({
    enum: ['beforePhoto', 'afterPhoto'],
    nullable: true,
    description: 'A photo the ticket still needs before this move',
  })
  blockedBy!: string | null;
}

/** The last time the ticket was sent back from verification. */
export class TicketRejectionView {
  @ApiProperty()
  remarks!: string;

  @ApiProperty()
  byName!: string;

  @ApiProperty({ format: 'date-time' })
  at!: string;
}

/** Spec 0033, AC-9: the override behind the ticket's latest status move. */
export class TicketOverrideView {
  @ApiProperty()
  byName!: string;

  @ApiProperty({ format: 'date-time' })
  at!: string;

  @ApiProperty()
  reason!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The status it moved the ticket out of',
  })
  from!: string | null;
}

/**
 * One ticket in full: `GET /vrms/repairs/:id`, and the reply of `POST /vrms/repairs` and
 * `PATCH /vrms/repairs/:id/status`.
 */
/** Spec 0033, AC-12: the truck's other open ticket. */
export class TicketOpenRefView {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'REP-20261116-A1B2' })
  repairNumber!: string;
}

/** Spec 0038, 0004 AC-41: the approval settings, for the close dialog's preview (0003 AC-34). */
export class ApprovalPolicyView {
  @ApiProperty({ description: 'outsource.approvalThreshold, PHP' })
  threshold!: number;

  @ApiProperty({ description: 'outsource.overAuthorizedPercent' })
  overAuthorizedPercent!: number;
}

/** Spec 0038: one outside shop job. Money fields are null without the money right (0038 AC-3). */
export class OutsourcedJobView {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'REP-20261203-K7Q2-S1' })
  jobOrderNumber!: string;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'The stored job order PDF (an attachment); null while it is not ready, so the panel offers Retry (0002 AC-26)',
  })
  jobOrderId!: string | null;

  @ApiProperty()
  sequence!: number;

  @ApiProperty({ enum: OutsourcedJobState })
  state!: OutsourcedJobState;

  @ApiProperty({ format: 'uuid' })
  vmmsProviderId!: string;

  @ApiProperty()
  shopName!: string;

  @ApiProperty()
  reasonName!: string;

  @ApiProperty({ type: String, nullable: true })
  reasonNote!: string | null;

  @ApiProperty()
  freeMechanicsAtSend!: number;

  @ApiProperty()
  workRequested!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  sentAt!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  expectedAt!: string;

  @ApiProperty({ format: 'uuid' })
  sentByUserId!: string;

  @ApiProperty()
  sentByName!: string;

  @ApiProperty({
    description:
      "The caller may see this job's money (ticket.outsource.costs, ticket.costs.view, or an approver while it waits)",
  })
  moneyVisible!: boolean;

  @ApiProperty({ type: Number, nullable: true })
  authorizedAmount!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  finalCost!: number | null;

  @ApiProperty({
    type: ApprovalPolicyView,
    nullable: true,
    description: 'With the money only (0003 AC-34)',
  })
  approvalPolicy!: ApprovalPolicyView | null;

  @ApiProperty({
    description:
      'The caller holds ticket.outsource.approve and the job awaits approval (0004 AC-42); the server still refuses the closer',
  })
  canApprove!: boolean;

  @ApiProperty({
    description:
      'Awaiting approval with nobody but the closer holding ticket.outsource.approve (0004 AC-44)',
  })
  noOtherApprover!: boolean;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  returnedAt!: string | null;

  @ApiProperty({ type: String, nullable: true })
  inspectionNote!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  closedByUserId!: string | null;

  @ApiProperty({ type: String, nullable: true })
  closedByName!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  closeSubmittedAt!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    enum: ['THRESHOLD', 'OVER_AUTHORIZED', 'BOTH'],
  })
  approvalRule!: string | null;

  @ApiProperty({ type: String, nullable: true })
  approvedByName!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  approvedAt!: string | null;

  @ApiProperty()
  returnedCount!: number;

  @ApiProperty({ type: String, nullable: true })
  lastReturnReason!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  endedAt!: string | null;

  @ApiProperty({ type: String, nullable: true })
  endReason!: string | null;
}

export class TicketKnowledgeHintView {
  @ApiProperty({
    description:
      'Size of the group of similar unlinked issues this one is in; 0 when linked',
  })
  recurringCount!: number;

  @ApiProperty()
  recurring!: boolean;

  @ApiProperty()
  suggestionOpen!: boolean;
}

export class TicketDetailIssueView extends TicketIssueView {
  @ApiProperty({
    type: TicketKnowledgeHintView,
    nullable: true,
    description:
      'Null without knowledge.suggest or while the knowledge module is off',
  })
  knowledgeHint!: TicketKnowledgeHintView | null;
}

export class TicketDetailResponse extends TicketView {
  @ApiProperty({ type: [TicketDetailIssueView] })
  declare issues: TicketDetailIssueView[];

  @ApiProperty({ type: [TicketMoveView] })
  moves!: TicketMoveView[];

  @ApiProperty({
    type: TicketRejectionView,
    nullable: true,
    description: 'Only while in progress or on hold after a send back',
  })
  lastRejection!: TicketRejectionView | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'The first move into In progress or Outsourced; never cleared',
  })
  workStartedAt!: string | null;

  @ApiProperty({
    type: [ExpediteRequestView],
    description:
      'Waiting BMS expedite requests, oldest first (spec 0029, AC-18)',
  })
  expediteRequests!: ExpediteRequestView[];

  @ApiProperty({
    description:
      'The truck is linked to VMMS, so a status change reaches it (spec 0033, AC-10)',
  })
  truckInVmms!: boolean;

  @ApiProperty({
    type: TicketOverrideView,
    nullable: true,
    description:
      'Only while the latest status move is an Admin override (spec 0033, AC-9)',
  })
  override!: TicketOverrideView | null;

  @ApiProperty({
    description:
      'Closed by an Admin override, so nobody verified it (spec 0033, AC-5)',
  })
  closedByOverride!: boolean;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The Admin whose override closed it',
  })
  closedByOverrideName!: string | null;

  @ApiProperty({
    description:
      'The truck is still in the active fleet, so a closed or cancelled ticket can reopen (spec 0033, AC-12)',
  })
  truckInFleet!: boolean;

  @ApiProperty({
    type: TicketOpenRefView,
    nullable: true,
    description:
      "The truck's other open ticket, which blocks a reopen. Filled only on a closed or cancelled ticket read by someone who can override (spec 0033, AC-12)",
  })
  vehicleOpenTicket!: TicketOpenRefView | null;

  @ApiProperty({
    type: TransferRequestView,
    nullable: true,
    description: 'The waiting transfer request, if any (spec 0034, AC-4)',
  })
  transferRequest!: TransferRequestView | null;

  @ApiProperty({
    description:
      'The caller is on the ticket with ticket.work, it is Assigned or In progress, and no request waits (spec 0034, AC-1)',
  })
  canRequestTransfer!: boolean;

  @ApiProperty({
    type: OutsourcedJobView,
    nullable: true,
    description:
      'The open outside shop job (at the shop or awaiting approval), if any (spec 0038, 0002 AC-22)',
  })
  outsourceJob!: OutsourcedJobView | null;

  @ApiProperty({
    description: 'How many times this ticket went to an outside shop',
  })
  outsourceJobCount!: number;

  @ApiProperty({
    type: HoldDetailView,
    nullable: true,
    description: 'The open hold in full (spec 0049)',
  })
  declare hold: HoldDetailView | null;

  @ApiProperty({
    type: HoldToDecideView,
    nullable: true,
    description:
      'The newest ended hold nobody confirmed or rejected, for approvers (spec 0049, AC-17)',
  })
  holdToDecide!: HoldToDecideView | null;

  @ApiProperty({
    description:
      'Hold part lines waiting to be added to the costs, while the caller may edit them (spec 0049, AC-18)',
  })
  holdPartsToAdd!: number;
}

/** `POST /vrms/repairs`: the ticket, plus whether the truck came from the copy (spec 0029, AC-5). */
export class TicketCreatedResponse extends TicketDetailResponse {
  @ApiProperty({
    description:
      "True when VMMS couldn't be reached and the truck's facts came from VRMS's last copy",
  })
  fleetStale!: boolean;
}

/** Spec 0030, AC-9: one issue's hours in the automatic date. */
export class DueDatePreviewIssue {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  description!: string;

  @ApiProperty()
  hours!: number;

  @ApiProperty({ enum: ['KNOWLEDGE', 'ESTIMATE', 'CATEGORY', 'NONE'] })
  from!: string;
}

/** GET /vrms/repairs/:id/due-date/automatic: the date a reset would set now (spec 0030, AC-9). */
export class DueDatePreviewResponse {
  @ApiProperty({ type: String, format: 'date-time' })
  dueAt!: string;

  @ApiProperty({ enum: ['PRIORITY', 'ISSUE_TYPE'] })
  source!: string;

  @ApiProperty()
  priorityHours!: number;

  @ApiProperty()
  issueHours!: number;

  @ApiProperty()
  escalated!: boolean;

  @ApiProperty({ type: [DueDatePreviewIssue] })
  issues!: DueDatePreviewIssue[];
}
