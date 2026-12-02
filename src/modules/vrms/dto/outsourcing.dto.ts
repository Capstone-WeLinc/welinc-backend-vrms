import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  Length,
  Max,
  MaxLength,
} from 'class-validator';
import { OutsourcedJobView, TicketDetailResponse } from '../repairs.response';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

// Spec 0038: outside shop jobs. Amounts are PHP with two decimals.

/** The most a job may be authorized for or cost (0002 AC-15, 0003 AC-32). */
export const MAX_SHOP_AMOUNT = 10_000_000;

/** POST /vrms/repairs/:id/outsource (0002 AC-15, AC-16). */
export class SendToShopDto {
  @ApiProperty({ format: 'uuid', description: "VMMS's shop id (route 8)" })
  @IsUUID()
  vmmsProviderId: string;

  @ApiProperty({
    format: 'uuid',
    description: 'An active value of the outsource_reason lookup list',
  })
  @IsUUID()
  reasonId: string;

  @ApiProperty({ required: false, maxLength: 500 })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500, { message: 'Keep the note to 500 characters.' })
  reasonNote?: string;

  @ApiProperty({ minLength: 10, maxLength: 2000 })
  @Transform(trim)
  @IsString()
  @Length(10, 2000, {
    message: 'Describe the work in 10 to 2000 characters.',
  })
  workRequested: string;

  @ApiProperty({
    format: 'date-time',
    description: 'Not in the future, at most 7 days back',
  })
  @IsISO8601()
  sentAt: string;

  @ApiProperty({
    format: 'date-time',
    description: 'After sentAt, at most 90 days after it',
  })
  @IsISO8601()
  expectedAt: string;

  @ApiProperty({
    required: false,
    minimum: 0.01,
    maximum: MAX_SHOP_AMOUNT,
    description: 'PHP; needs ticket.outsource.costs',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  @Max(MAX_SHOP_AMOUNT)
  authorizedAmount?: number;

  @ApiProperty({ format: 'date-time' })
  @IsISO8601()
  lastUpdatedAt: string;
}

export class OutsourceReasonView {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  name!: string;
}

export class OutsideShopView {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({ type: String, nullable: true })
  contactPerson!: string | null;

  @ApiProperty({ type: String, nullable: true })
  phone!: string | null;

  @ApiProperty({ type: String, nullable: true })
  address!: string | null;
}

/** GET /vrms/repairs/:id/outsource/context (0002 AC-15). */
export class OutsourceContextResponse {
  @ApiProperty({ type: [OutsideShopView] })
  shops!: OutsideShopView[];

  @ApiProperty({
    description:
      "True when the list isn't VMMS's live answer (a kept or stand in list): a send answers 503 until VMMS answers",
  })
  stale!: boolean;

  @ApiProperty({ type: [OutsourceReasonView] })
  reasons!: OutsourceReasonView[];

  @ApiProperty({ description: 'In house mechanics free right now (AC-17)' })
  freeMechanics!: number;

  @ApiProperty({ description: 'One line per issue, "Issue 1: …"' })
  workRequestedDraft!: string;

  @ApiProperty({ example: 'REP-20261203-K7Q2-S1' })
  nextJobOrderNumber!: string;
}

/** 201 from a send: the job and the ticket in full. */
export class SendToShopResponse {
  @ApiProperty({ type: OutsourcedJobView })
  job!: OutsourcedJobView;

  @ApiProperty({ type: TicketDetailResponse })
  ticket!: TicketDetailResponse;
}

export class JobOrderAttachmentView {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'JOB_ORDER' })
  kind!: string;

  @ApiProperty({ example: 'REP-20261203-K7Q2-S1.pdf' })
  fileName!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;
}

/** POST /vrms/repairs/:id/outsource/job-order (0002 AC-26). */
export class JobOrderResponse {
  @ApiProperty({ type: JobOrderAttachmentView })
  attachment!: JobOrderAttachmentView;
}

/** POST /vrms/repairs/:id/outsource/close (0003 AC-32, AC-35). */
export class CloseShopJobDto {
  @ApiProperty({
    type: [String],
    format: 'uuid',
    minItems: 1,
    maxItems: 10,
    description: 'Live RECEIPT attachments already linked to the open job',
  })
  @IsArray()
  @ArrayMinSize(1, { message: "Add the shop's receipt." })
  @ArrayMaxSize(10)
  @IsUUID('all', { each: true })
  receiptIds: string[];

  @ApiProperty({ minimum: 0.01, maximum: MAX_SHOP_AMOUNT, description: 'PHP' })
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'Enter the final cost from the receipt.' },
  )
  @IsPositive({ message: 'Enter the final cost from the receipt.' })
  @Max(MAX_SHOP_AMOUNT)
  finalCost: number;

  @ApiProperty({
    format: 'date-time',
    description: 'Not before the send, not in the future',
  })
  @IsISO8601()
  returnedAt: string;

  @ApiProperty({ required: false, maxLength: 500 })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500, { message: 'Keep the inspection note to 500 characters.' })
  inspectionNote?: string;

  @ApiProperty({ format: 'date-time' })
  @IsISO8601()
  lastUpdatedAt: string;
}

/** 200 from a close: the ticket, the job, and whether it now waits for approval. */
export class CloseShopJobResponse {
  @ApiProperty({ type: TicketDetailResponse })
  ticket!: TicketDetailResponse;

  @ApiProperty({ type: OutsourcedJobView })
  job!: OutsourcedJobView;

  @ApiProperty()
  approvalNeeded!: boolean;
}

/** POST /vrms/repairs/:id/outsource/approve (0004 AC-43). */
export class ApproveShopJobDto {
  @ApiProperty({ format: 'date-time' })
  @IsISO8601()
  lastUpdatedAt: string;
}

/** POST /vrms/repairs/:id/outsource/return (0004 AC-45). */
export class ReturnShopJobDto {
  @ApiProperty({ minLength: 5, maxLength: 500 })
  @Transform(trim)
  @IsString()
  @Length(5, 500, { message: 'Say what to fix, in 5 to 500 characters.' })
  reason: string;

  @ApiProperty({ format: 'date-time' })
  @IsISO8601()
  lastUpdatedAt: string;
}

/** 200 from an approve or a return: the ticket and the job. */
export class ShopJobDecisionResponse {
  @ApiProperty({ type: TicketDetailResponse })
  ticket!: TicketDetailResponse;

  @ApiProperty({ type: OutsourcedJobView })
  job!: OutsourcedJobView;
}

/** POST /vrms/repairs/:id/outsource/bring-back (0002 AC-29). */
export class BringBackDto {
  @ApiProperty({ minLength: 5, maxLength: 500 })
  @Transform(trim)
  @IsString()
  @Length(5, 500, { message: 'Say why, in 5 to 500 characters.' })
  reason: string;

  @ApiProperty({ format: 'date-time' })
  @IsISO8601()
  lastUpdatedAt: string;
}

/** 200 from a bring back: the ticket in full. */
export class BringBackResponse {
  @ApiProperty({ type: TicketDetailResponse })
  ticket!: TicketDetailResponse;
}

// ── Outside shops section (0001 AC-9 to AC-12) ─────────────────────────────

export class ShopContactView {
  @ApiProperty({ type: String, nullable: true })
  contactPerson!: string | null;

  @ApiProperty({ type: String, nullable: true })
  phone!: string | null;

  @ApiProperty({ type: String, nullable: true })
  address!: string | null;
}

export class ShopNumbersView {
  @ApiProperty({ format: 'uuid' })
  vmmsProviderId!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({ description: "In VMMS's active list (0001 AC-9)" })
  listed!: boolean;

  @ApiProperty({ type: ShopContactView, nullable: true })
  contact!: ShopContactView | null;

  @ApiProperty()
  jobsSent!: number;

  @ApiProperty({ description: 'Open jobs, whatever the period' })
  atShopNow!: number;

  @ApiProperty()
  closedJobs!: number;

  @ApiProperty({ type: Number, nullable: true })
  avgDaysAtShop!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  avgDaysPromised!: number | null;

  @ApiProperty({ type: Number, nullable: true, description: '0 to 1' })
  onTimeShare!: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'PHP; null without ticket.outsource.costs or ticket.costs.view',
  })
  spend!: number | null;

  @ApiProperty()
  sentBack!: number;
}

export class OutsideShopsResponse {
  @ApiProperty({ enum: ['month', 'quarter', 'year', 'all'] })
  period!: string;

  @ApiProperty({
    description: "VMMS's list is a kept copy, or VMMS can't be reached",
  })
  stale!: boolean;

  @ApiProperty()
  vmmsReached!: boolean;

  @ApiProperty({ type: [ShopNumbersView] })
  shops!: ShopNumbersView[];
}

export class ShopJobRowView {
  @ApiProperty({ format: 'uuid' })
  jobId!: string;

  @ApiProperty()
  jobOrderNumber!: string;

  @ApiProperty({ format: 'uuid' })
  ticketId!: string;

  @ApiProperty()
  plate!: string;

  @ApiProperty({
    enum: [
      'AT_SHOP',
      'AWAITING_APPROVAL',
      'CLOSED',
      'PULLED_BACK',
      'CANCELLED',
    ],
  })
  state!: string;

  @ApiProperty({ format: 'date-time' })
  sentAt!: string;

  @ApiProperty({ format: 'date-time' })
  expectedAt!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  returnedAt!: string | null;

  @ApiProperty({ type: Number, nullable: true })
  finalCost!: number | null;
}

export class ShopJobsResponse {
  @ApiProperty({ type: [ShopJobRowView] })
  data!: ShopJobRowView[];

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  nextCursor!: string | null;
}
