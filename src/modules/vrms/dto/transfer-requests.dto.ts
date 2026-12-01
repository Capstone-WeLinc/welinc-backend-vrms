import { ApiProperty } from '@nestjs/swagger';
import { RepairStatus, TransferStatus } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsOptional,
  IsString,
  IsUUID,
  Length,
  MaxLength,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

// Spec 0034: asking for, answering and listing transfer requests.

/** POST /vrms/repairs/:id/transfer-requests (AC-1, AC-2). */
export class CreateTransferRequestDto {
  @ApiProperty({
    format: 'uuid',
    description: 'An active value of the transfer_reason lookup list',
  })
  @IsUUID()
  reasonId: string;

  @ApiProperty({
    required: false,
    maxLength: 500,
    description: 'Required when the reason is Other',
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500, { message: 'Keep the note to 500 characters.' })
  note?: string;

  @ApiProperty({ required: false, format: 'uuid' })
  @IsOptional()
  @IsUUID()
  suggestedMechanicId?: string;
}

/** POST /vrms/transfer-requests/:id/approve (AC-5). */
export class ApproveTransferDto {
  @ApiProperty({
    required: false,
    format: 'uuid',
    description:
      'Who takes over; required unless another mechanic stays on the ticket',
  })
  @IsOptional()
  @IsUUID()
  replacementMechanicId?: string;
}

/** POST /vrms/transfer-requests/:id/reject (AC-6). */
export class RejectTransferDto {
  @ApiProperty({ minLength: 5, maxLength: 500 })
  @Transform(trim)
  @IsString()
  @Length(5, 500, { message: 'Say why, in 5 to 500 characters.' })
  reason: string;
}

export class TransferPersonRef {
  @ApiProperty({ format: 'uuid', description: 'The mechanics row id' })
  id: string;

  @ApiProperty()
  name: string;
}

export class TransferReasonRef {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ example: 'Leave or off shift' })
  name: string;
}

/** The waiting request on the ticket page banner (AC-4). */
export class TransferRequestView {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ enum: TransferStatus })
  status: TransferStatus;

  @ApiProperty({ type: TransferPersonRef, description: 'The requester' })
  requester: TransferPersonRef;

  @ApiProperty({
    format: 'uuid',
    description: "The requester's welinc-auth id, to tell the requester apart",
  })
  requestedByUserId: string;

  @ApiProperty({ type: TransferReasonRef })
  reason: TransferReasonRef;

  @ApiProperty({ type: String, nullable: true })
  note: string | null;

  @ApiProperty({ type: TransferPersonRef, nullable: true })
  suggestedMechanic: TransferPersonRef | null;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;

  @ApiProperty({
    description:
      'The caller holds ticket.assign and is not the requester (AC-5, AC-10)',
  })
  canDecide: boolean;

  @ApiProperty({ description: 'The caller is the requester (AC-7)' })
  canWithdraw: boolean;
}

/** One waiting request on the Chief and Admin dashboards (AC-13). */
export class TransferQueueItem {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'uuid' })
  repairTicketId: string;

  @ApiProperty({ example: 'REP-20261201-A1B2' })
  repairNumber: string;

  @ApiProperty()
  vehiclePlate: string;

  @ApiProperty({ enum: RepairStatus })
  ticketStatus: RepairStatus;

  @ApiProperty()
  requesterName: string;

  @ApiProperty({ example: 'Too much work' })
  reason: string;

  @ApiProperty({ type: String, nullable: true })
  note: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;
}

export class TransferQueueResponse {
  @ApiProperty({
    type: [TransferQueueItem],
    description: 'Oldest first, at most 50',
  })
  items: TransferQueueItem[];

  @ApiProperty({ description: 'Every waiting request the caller can read' })
  waitingCount: number;
}
