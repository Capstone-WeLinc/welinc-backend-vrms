import { TicketChangeDecision } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsEnum,
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  Min,
} from 'class-validator';

// Spec 0044 AC-28, AC-29

export class ReviewQueryDto {
  @IsOptional()
  @IsString()
  @Length(1, 30)
  type?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  page?: number;
}

export class MarkReviewedDto {
  @IsISO8601()
  lastUpdatedAt: string;
}

export class DecideChangeDto {
  @IsUUID()
  entryId: string;

  @IsIn(['ADDED', 'REWORDED'])
  kind: 'ADDED' | 'REWORDED';

  @IsString()
  @Length(64, 64)
  textKey: string;

  @IsEnum(TicketChangeDecision)
  decision: TicketChangeDecision;
}
