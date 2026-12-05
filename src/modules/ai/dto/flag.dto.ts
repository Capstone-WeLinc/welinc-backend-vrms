import { FixFeedbackReason } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsIn,
  IsString,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';

/** The AI subset of spec 0044's reason list (spec 0042, AC-27). */
export const AI_FLAG_REASONS: FixFeedbackReason[] = [
  'WRONG_PROBLEM',
  'WRONG_PARTS',
  'TOO_VAGUE',
  'UNSAFE',
  'OTHER',
];

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class FlagDto {
  @IsIn(AI_FLAG_REASONS)
  reason!: FixFeedbackReason;

  /** 5 to 300 characters when given, required for Other. */
  @ValidateIf((o: FlagDto) => o.reason === 'OTHER' || o.note != null)
  @IsString()
  @Transform(trim)
  @MinLength(5)
  @MaxLength(300)
  note?: string;
}

export class ReviewFlagsDto {
  @IsIn(['KEEP', 'HIDE'])
  decision!: 'KEEP' | 'HIDE';
}
