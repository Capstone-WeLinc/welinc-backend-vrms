import { ApiPropertyOptional, ApiProperty } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import type { Frequency } from '../report-types';

// Spec 0041, AC-35 and API surface.

export const FREQUENCIES: Frequency[] = [
  'DAILY',
  'WEEKLY',
  'MONTHLY',
  'YEARLY',
];

/** QA Dec 2026: a schedule's own days and time. Each left out keeps the cadence's default. */
class ScheduleChoicesDto {
  @ApiPropertyOptional({
    type: [Number],
    description:
      'Days of the week, 0 Sunday to 6 Saturday. DAILY: weekdays only is [1,2,3,4,5]; WEEKLY: one or more days. Empty for the default.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(0)
  @ArrayMaxSize(7)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(6, { each: true })
  days?: number[];

  @ApiPropertyOptional({
    nullable: true,
    description: 'MONTHLY: 1 to 28, or -1 for the last day. Null for the 1st.',
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsIn([-1, ...Array.from({ length: 28 }, (_, i) => i + 1)], {
    message: 'monthDay is 1 to 28, or -1 for the last day.',
  })
  monthDay?: number | null;

  @ApiPropertyOptional({
    nullable: true,
    description:
      'HH:MM, Philippine time. Null for the reports.subscription_hour setting.',
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'sendTime is HH:MM.' })
  sendTime?: string | null;
}

export class CreateSubscriptionDto extends ScheduleChoicesDto {
  @ApiPropertyOptional({ description: 'This or savedReportId' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  reportKey?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  savedReportId?: string;

  @ApiPropertyOptional({
    description: 'Ready made reports only; the period is not stored',
    additionalProperties: { type: 'string' },
  })
  @IsOptional()
  @IsObject()
  filters?: Record<string, unknown>;

  @ApiProperty({ enum: FREQUENCIES })
  @IsIn(FREQUENCIES)
  frequency: Frequency;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  skipWhenEmpty?: boolean;
}

export class UpdateSubscriptionDto extends ScheduleChoicesDto {
  @ApiPropertyOptional({ enum: FREQUENCIES })
  @IsOptional()
  @IsIn(FREQUENCIES)
  frequency?: Frequency;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  skipWhenEmpty?: boolean;
}
