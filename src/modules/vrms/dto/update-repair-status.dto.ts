import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  IsNumber,
  IsInt,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { FixFeedbackReason, RepairStatus } from '@prisma/client';
import { IsQuarterStep } from '../../knowledge/dto/entry-fields.dto';
import { AMOUNT_TOO_BIG, MAX_AMOUNT } from '../ticket-total';

const NOT_FOLLOWED_REASONS = Object.values(FixFeedbackReason).filter(
  (r) => r !== FixFeedbackReason.UNSAFE,
);

// Spec 0007, AC-31: "What fixed it" for one issue, sent on the move to For verification.
export class IssueResolutionDto {
  @IsUUID()
  issueId: string;

  // Required (5 to 500) for an unlinked issue; the service checks that per issue
  @IsOptional()
  @IsString()
  @MaxLength(500)
  resolutionNote?: string;

  @IsOptional()
  @IsNumber()
  @Min(0.25)
  @Max(200)
  @IsQuarterStep('Hours spent go in steps of 0.25.')
  hoursSpent?: number;

  @IsOptional()
  @IsBoolean()
  followedKnownFix?: boolean;

  // Spec 0044 AC-33: the one tap reason when "Followed the known fix" is unticked. No Unsafe
  @IsOptional()
  @IsIn(NOT_FOLLOWED_REASONS)
  notFollowedReason?: FixFeedbackReason;
}

export class UpdateRepairStatusDto {
  // Spec 0039, AC-6, AC-7 and AC-10: the caller's own clock on Start work, Resume and the moves
  // out of In progress. All optional: without them the move counts from now
  @IsOptional()
  @IsUUID()
  clockEntryId?: string;

  @IsOptional()
  @IsISO8601()
  clockAt?: string;

  @IsOptional()
  @IsIn(['PHONE', 'WEB'])
  clockSource?: 'PHONE' | 'WEB';

  @IsEnum(RepairStatus)
  status: RepairStatus;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  cancellationReason?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_AMOUNT, { message: AMOUNT_TOO_BIG })
  partsCost?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_AMOUNT, { message: AMOUNT_TOO_BIG })
  laborCost?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  remarks?: string;

  // Required, so every move runs the stale check (spec 0014, AC-12)
  @IsISO8601()
  lastUpdatedAt: string;

  // Spec 0029 (child 0005), AC-31: the closing odometer, only read on the close (at least the
  // opening reading). VMMS gets it on COMPLETED
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(9_999_999)
  closingOdometer?: number;

  // Spec 0029 (child 0005), AC-28: a close as beyond repair asks VMMS to retire the truck
  @IsOptional()
  @IsIn(['REPAIRED', 'BEYOND_REPAIR'])
  closeOutcome?: 'REPAIRED' | 'BEYOND_REPAIR';

  // Required (5 to 500) with BEYOND_REPAIR; the service checks it
  @IsOptional()
  @IsString()
  @MaxLength(500)
  beyondRepairReason?: string;

  // Optional with BEYOND_REPAIR: what fixing the truck would cost, in pesos, sent to VMMS
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99_999_999.99)
  estimatedRepairCost?: number;

  // Only read on In progress to For verification (spec 0007, AC-31)
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => IssueResolutionDto)
  resolutions?: IssueResolutionDto[];
}
