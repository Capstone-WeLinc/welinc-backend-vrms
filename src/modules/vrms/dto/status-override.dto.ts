import { IsEnum, IsIn, IsString, Length } from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';
import { RepairStatus } from '@prisma/client';
import { OVERRIDE_TARGETS, type OverrideTarget } from '../ticket-transitions';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

// Spec 0033, API surface: POST /vrms/repairs/:id/status-override
export class StatusOverrideDto {
  /** AC-2: one of the six core statuses (never On hold, Outsourced or Pending approval). */
  @ApiProperty({ enum: OVERRIDE_TARGETS })
  @IsIn(OVERRIDE_TARGETS)
  status: OverrideTarget;

  /** AC-2: 5 to 500 characters after trimming. */
  @Transform(trim)
  @IsString()
  @Length(5, 500, { message: 'The reason must be 5 to 500 characters.' })
  reason: string;

  /** AC-11: the status the dialog was opened on; a different one answers 409 STATUS_CHANGED. */
  @IsEnum(RepairStatus)
  expectedStatus: RepairStatus;
}
