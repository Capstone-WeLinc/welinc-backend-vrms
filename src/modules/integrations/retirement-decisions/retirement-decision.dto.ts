import { ApiProperty } from '@nestjs/swagger';
import {
  IsIn,
  IsISO8601,
  IsString,
  IsUUID,
  Length,
  ValidateIf,
} from 'class-validator';

/** Spec 0029 (child 0005), AC-28, route 16: VMMS's answer to a retirement request. */
export class RetirementDecisionDto {
  @ApiProperty({ format: 'uuid', description: 'The duplicate key' })
  @IsUUID()
  eventId!: string;

  @ApiProperty({
    format: 'uuid',
    description: 'The requestId VRMS sent on route 14',
  })
  @IsUUID()
  requestId!: string;

  @ApiProperty({ enum: ['APPROVED', 'DECLINED'] })
  @IsIn(['APPROVED', 'DECLINED'])
  decision!: 'APPROVED' | 'DECLINED';

  @ApiProperty({
    required: false,
    minLength: 5,
    maxLength: 500,
    description: 'Required when declined',
  })
  @ValidateIf(
    (o: RetirementDecisionDto) =>
      o.decision === 'DECLINED' || o.reason !== undefined,
  )
  @IsString()
  @Length(5, 500)
  reason?: string;

  @ApiProperty({ format: 'date-time' })
  @IsISO8601({ strict: true })
  occurredAt!: string;
}

export class RetirementDecisionAcceptedView {
  @ApiProperty({ format: 'uuid' })
  requestId!: string;

  @ApiProperty({ enum: ['APPROVED', 'DECLINED'] })
  status!: 'APPROVED' | 'DECLINED';

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'REP-20261203-K7Q2',
    description: 'The ticket VRMS opened on a decline',
  })
  newRepairTicketNumber!: string | null;

  @ApiProperty({ description: 'True when this eventId was already applied' })
  duplicate!: boolean;
}
