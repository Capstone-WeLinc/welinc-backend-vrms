import { ApiPropertyOptional, ApiProperty } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import type { Frequency } from '../report-types';

// Spec 0041, AC-35 and API surface.

export const FREQUENCIES: Frequency[] = [
  'DAILY',
  'WEEKLY',
  'MONTHLY',
  'YEARLY',
];

export class CreateSubscriptionDto {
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

export class UpdateSubscriptionDto {
  @ApiPropertyOptional({ enum: FREQUENCIES })
  @IsOptional()
  @IsIn(FREQUENCIES)
  frequency?: Frequency;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  skipWhenEmpty?: boolean;
}
