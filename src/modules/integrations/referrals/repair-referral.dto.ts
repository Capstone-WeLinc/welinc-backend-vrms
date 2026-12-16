import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  Allow,
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

// Spec 0029 (child 0002): VMMS's referral as its sender builds it. Strict on ids, the odometer
// and the findings count; lenient on text (cut, not refused), because VMMS never retries a 4xx.
// Text fields are any string here, including empty, and the service trims and cuts them.

export class ReferralFindingDto {
  @ApiProperty({ description: 'VMMS checklist item id; may be empty' })
  @IsString()
  checklistItemId!: string;

  @ApiProperty({
    description: 'Cut to 200 characters; empty becomes "Finding"',
  })
  @IsString()
  label!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Cut to 2000 characters; empty becomes null',
  })
  @IsOptional()
  @IsString()
  note!: string | null;

  // Spec 0052, AC-5: read leniently by `storedFindingDetails`, never refused; any value passes here
  @ApiProperty({
    type: String,
    nullable: true,
    required: false,
    description: "The VMMS mechanic's note; cut to 2000 characters",
  })
  @Allow()
  mechanicNote?: unknown;

  @ApiProperty({
    type: String,
    nullable: true,
    required: false,
    description: 'Cut to 500 characters',
  })
  @Allow()
  expectedResult?: unknown;

  @ApiProperty({
    type: Object,
    nullable: true,
    required: false,
    description:
      '{ label (100), unit (30), value, min, max }; dropped without a finite value. Unknown keys are ignored',
  })
  @Allow()
  measurement?: unknown;

  @ApiProperty({
    type: String,
    nullable: true,
    required: false,
    description: 'Cut to 200 characters',
  })
  @Allow()
  partsUsed?: unknown;

  @ApiProperty({
    type: String,
    nullable: true,
    required: false,
    description: 'Cut to 20 characters',
  })
  @Allow()
  quantity?: unknown;
}

/** Spec 0052, AC-1: one photo of a failed item, which VRMS copies through route 18. */
export class ReferralPhotoDto {
  @ApiProperty({ format: 'uuid', description: "VMMS's attachment id" })
  @IsUUID()
  photoId!: string;

  @ApiProperty({
    format: 'uuid',
    description:
      "One of the findings' checklistItemId, else the photo is ignored",
  })
  @IsUUID()
  checklistItemId!: string;

  @ApiProperty({ description: 'Cut to 255 characters' })
  @IsString()
  fileName!: string;
}

export class RepairReferralDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  referralId!: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  vmmsVehicleId!: string;

  @ApiProperty({ description: 'Cut to 20 characters' })
  @IsString()
  vehiclePlate!: string;

  @ApiProperty({
    enum: ['INSPECTION', 'FUEL_ANOMALY'],
    required: false,
    description:
      'Where the referral came from; INSPECTION when left out (spec 0029 child 0005, AC-30)',
  })
  @IsOptional()
  @IsIn(['INSPECTION', 'FUEL_ANOMALY'])
  source?: 'INSPECTION' | 'FUEL_ANOMALY';

  @ApiProperty({
    format: 'uuid',
    required: false,
    description: 'Required with INSPECTION, left out with FUEL_ANOMALY',
  })
  @IsOptional()
  @IsUUID()
  maintenanceScheduleId?: string;

  @ApiProperty({
    required: false,
    description:
      'Cut to 40 characters. Required with INSPECTION, optional with FUEL_ANOMALY',
  })
  @IsOptional()
  @IsString()
  workOrderNumber?: string;

  @ApiProperty({
    format: 'uuid',
    required: false,
    description: "VMMS's fuel transaction; required with FUEL_ANOMALY only",
  })
  @IsOptional()
  @IsUUID()
  fuelTransactionId?: string;

  @ApiProperty({ minimum: 0 })
  @IsInt()
  @Min(0)
  @Max(2147483647)
  odometerReading!: number;

  @ApiProperty({ type: [ReferralFindingDto], minItems: 1, maxItems: 100 })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ReferralFindingDto)
  findings!: ReferralFindingDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Cut to 4000 characters; empty becomes null',
  })
  @IsOptional()
  @IsString()
  chiefMechanicRemarks!: string | null;

  // Spec 0052, AC-1 and AC-2: the first 20 kept, in body order; ignored on a fuel anomaly (AC-4)
  @ApiProperty({ type: [ReferralPhotoDto], required: false })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ReferralPhotoDto)
  photos?: ReferralPhotoDto[];

  // Spec 0052, AC-6 and AC-8: a plain object, read leniently; unknown keys inside are ignored
  @ApiProperty({
    type: Object,
    required: false,
    description:
      'INSPECTION only: scheduleTitle, checklistType, checklistVersion, priority, mechanicName, chiefMechanicName, outsourcedProvider, garageId, inspectedAt, mechanicRemarks',
  })
  @IsOptional()
  @IsObject()
  inspection?: Record<string, unknown>;

  // Spec 0052, AC-7 and AC-8: FUEL_ANOMALY only
  @ApiProperty({
    type: Object,
    required: false,
    description:
      'FUEL_ANOMALY only: entryDate, liters, stationName, efficiencyKmPerL, rollingAverageKmPerL, thresholdPercent, filledBy',
  })
  @IsOptional()
  @IsObject()
  fuel?: Record<string, unknown>;
}

export class ReferralAcceptedView {
  @ApiProperty({ format: 'uuid' })
  referralId!: string;

  @ApiProperty({
    enum: ['WAITING', 'OPENED_TICKET', 'ADDED_TO_TICKET', 'REJECTED'],
  })
  status!: string;

  @ApiProperty({
    description:
      'True when this referral id was already received with the same body',
  })
  duplicate!: boolean;
}
