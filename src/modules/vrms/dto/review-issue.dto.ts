import { IssueReviewMark } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsISO8601,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';

// Spec 0035 child 0002: mark one issue Good or Not fixed (null clears the mark), with an
// optional note, while the ticket is For verification.
export class ReviewIssueDto {
  @ValidateIf((_, value) => value !== null)
  @IsEnum(IssueReviewMark)
  mark: IssueReviewMark | null;

  @IsOptional()
  @IsString()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @MaxLength(500)
  note?: string | null;

  @IsISO8601()
  lastUpdatedAt: string;
}
