import { FeedbackKind, FixFeedbackReason } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

// Spec 0044 AC-31, AC-33
export class CreateFeedbackDto {
  @IsUUID()
  entryId: string;

  @IsEnum(FeedbackKind)
  kind: FeedbackKind;

  @IsEnum(FixFeedbackReason)
  reason: FixFeedbackReason;

  /** 5 to 300 when given; required for OTHER (checked in the service). */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(5)
  @MaxLength(300)
  note?: string;

  /** Required for NOT_FOLLOWED: the issue the fix was linked to. */
  @IsOptional()
  @IsUUID()
  issueId?: string;
}

// Spec 0044 AC-32: clearing an Unsafe flag needs a written reason
export class ClearFeedbackDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MinLength(10)
  @MaxLength(300)
  note: string;
}
