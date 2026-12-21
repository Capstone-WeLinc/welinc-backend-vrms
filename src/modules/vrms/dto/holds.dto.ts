import { ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { MAX_AMOUNT } from '../ticket-total';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

// Spec 0049: putting a ticket on hold, deciding, resuming and moving the date. The length and
// range rules live in holds/hold-rules.ts so they answer VALIDATION_FAILED with field messages
// (AC-7); these only check the shapes.

/** A part the hold waits for (AC-5). */
export class HoldPartDto {
  @ApiProperty({ minLength: 1, maxLength: 100 })
  @IsString()
  @MaxLength(200)
  name: string;

  @ApiProperty({ minimum: 1, maximum: 999 })
  @IsInt()
  quantity: number;

  @ApiProperty({ required: false, maxLength: 100 })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(200)
  supplier?: string;

  // Spec 0051, AC-12: the Parts list value picked; left out, an exact name links by itself
  @ApiProperty({
    required: false,
    format: 'uuid',
    description: 'A part list value',
  })
  @IsOptional()
  @IsUUID()
  partId?: string;
}

/** POST /vrms/repairs/:id/holds (AC-5). */
export class StartHoldDto {
  @ApiProperty({ format: 'uuid', description: 'An active hold_reason value' })
  @IsUUID()
  reasonId: string;

  @ApiProperty({
    required: false,
    maxLength: 500,
    description: 'Required when the reason code is other',
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  note?: string;

  @ApiProperty({
    format: 'date-time',
    description: "After the hold's start, at most 60 days after it",
  })
  @IsISO8601()
  expectedAt: string;

  @ApiProperty({
    type: [HoldPartDto],
    description: 'Required and non empty for the parts reason, otherwise empty',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => HoldPartDto)
  parts?: HoldPartDto[];

  @ApiProperty({ format: 'date-time' })
  @IsISO8601()
  lastUpdatedAt: string;

  @ApiProperty({
    required: false,
    format: 'date-time',
    description:
      'Spec 0039 AC-7: when the phone queued the hold; clamped to now plus 2 minutes and to the status change',
  })
  @IsOptional()
  @IsISO8601()
  clockAt?: string;
}

/** POST .../holds/:holdId/confirm (AC-9). */
export class ConfirmHoldDto {
  @ApiProperty({ format: 'date-time' })
  @IsISO8601()
  lastUpdatedAt: string;
}

/** POST .../holds/:holdId/reject (AC-9). */
export class RejectHoldDto {
  @ApiProperty({ minLength: 5, maxLength: 500 })
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  reason: string;

  @ApiProperty({ format: 'date-time' })
  @IsISO8601()
  lastUpdatedAt: string;
}

/** POST .../holds/current/resume (AC-10): the clock fields of the status endpoint's Resume. */
export class ResumeHoldDto {
  @ApiProperty({ format: 'date-time' })
  @IsISO8601()
  lastUpdatedAt: string;

  @ApiProperty({ required: false, format: 'uuid' })
  @IsOptional()
  @IsUUID()
  clockEntryId?: string;

  @ApiProperty({ required: false, format: 'date-time' })
  @IsOptional()
  @IsISO8601()
  clockAt?: string;

  @ApiProperty({ required: false, enum: ['PHONE', 'WEB'] })
  @IsOptional()
  @IsIn(['PHONE', 'WEB'])
  clockSource?: 'PHONE' | 'WEB';
}

/** PATCH .../holds/current (AC-13). */
export class ChangeHoldDateDto {
  @ApiProperty({ format: 'date-time' })
  @IsISO8601()
  expectedAt: string;

  @ApiProperty({ minLength: 5, maxLength: 500 })
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  reason: string;

  @ApiProperty({ format: 'date-time' })
  @IsISO8601()
  lastUpdatedAt: string;

  @ApiProperty({ required: false, format: 'date-time' })
  @IsOptional()
  @IsISO8601()
  clockAt?: string;
}

/** One ticked line of POST /vrms/repairs/:id/hold-parts/add (AC-18). */
export class AddHoldPartLineDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  holdPartId: string;

  @ApiProperty({ minimum: 0 })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_AMOUNT)
  unitCost: number;

  @ApiProperty({ minimum: 1, maximum: 999 })
  @IsInt()
  @Min(1)
  @Max(999)
  quantity: number;
}

/** POST /vrms/repairs/:id/hold-parts/add (AC-18). */
export class AddHoldPartsDto {
  @ApiProperty({ type: [AddHoldPartLineDto] })
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => AddHoldPartLineDto)
  lines: AddHoldPartLineDto[];

  @ApiProperty({ type: [String], format: 'uuid' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  dismiss?: string[];

  @ApiProperty({ format: 'date-time' })
  @IsISO8601()
  lastUpdatedAt: string;
}
