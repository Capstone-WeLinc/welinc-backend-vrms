import { ApiProperty } from '@nestjs/swagger';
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

// Spec 0029 (child 0005), AC-32: asking VMMS to add a truck it doesn't have.

/** POST /vrms/register-requests. */
export class CreateRegisterRequestDto {
  @ApiProperty({ minLength: 2, maxLength: 20, example: 'NBX 4821' })
  @Transform(trim)
  @IsString()
  @Length(2, 20, { message: 'Enter the plate, 2 to 20 characters.' })
  plateNumber: string;

  @ApiProperty({ minLength: 2, maxLength: 100, example: 'Isuzu NQR' })
  @Transform(trim)
  @IsString()
  @Length(2, 100, { message: 'Enter the model, 2 to 100 characters.' })
  model: string;

  @ApiProperty({ required: false, format: 'uuid' })
  @IsOptional()
  @IsUUID()
  garageId?: string;

  @ApiProperty({ required: false, maxLength: 500 })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class RegisterRequestView {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ example: 'NBX 4821' })
  plateNumber: string;

  @ApiProperty()
  model: string;

  @ApiProperty({ type: String, nullable: true })
  garageName: string | null;

  @ApiProperty({ type: String, nullable: true })
  note: string | null;

  @ApiProperty()
  requestedByName: string;

  @ApiProperty({ enum: ['WAITING', 'READY'] })
  status: 'WAITING' | 'READY';

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'The truck, once it arrived through the sync',
  })
  vehicleId: string | null;

  @ApiProperty({
    enum: ['PENDING', 'SENT', 'FAILED', 'DISMISSED'],
    nullable: true,
    description:
      'The send to VMMS; FAILED until VMMS builds its receiver, and Retry on Deliveries resends',
  })
  deliveryStatus: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  readyAt: string | null;
}

export class RegisterRequestListResponse {
  @ApiProperty({ type: [RegisterRequestView] })
  items: RegisterRequestView[];
}
