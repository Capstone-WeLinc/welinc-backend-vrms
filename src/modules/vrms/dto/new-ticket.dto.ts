import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

// Spec 0048: query DTOs for GET /vrms/repairs/new/trips and /assignees.

function commaList({ value }: { value: unknown }): string[] | undefined {
  if (value == null) return undefined;
  const raw = (Array.isArray(value) ? value : [value]).flatMap((v) =>
    String(v).split(','),
  );
  return [...new Set(raw.map((v) => v.trim()).filter(Boolean))];
}

export class NewTicketTripsQueryDto {
  @ApiProperty({
    format: 'uuid',
    description: 'Garage whose active linked trucks are queried in BMS',
  })
  @IsUUID()
  garageId!: string;
}

export class NewTicketAssigneesQueryDto {
  @ApiProperty({
    format: 'uuid',
    description: 'Garage whose assignable mechanics are listed',
  })
  @IsUUID()
  garageId!: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Picked vehicle id, used to populate lastOnTruck',
  })
  @IsOptional()
  @IsUUID()
  vehicleId?: string;

  @ApiPropertyOptional({
    type: [String],
    format: 'uuid',
    description:
      'Issue category ids (repeated query param or comma-separated) for fixes90 and latestFixes',
  })
  @IsOptional()
  @Transform(commaList)
  @ArrayMaxSize(20)
  @IsUUID('all', { each: true })
  categoryIds?: string[];

  @ApiPropertyOptional({
    description:
      'Name or email text. With it the list also holds matching mechanics from other garages',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }): unknown =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MaxLength(100)
  search?: string;
}

export class LastDriverQueryDto {
  @ApiProperty({ format: 'uuid', description: 'The truck picked on the form' })
  @IsUUID()
  vehicleId!: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'The VMMS referral the ticket is opened from',
  })
  @IsOptional()
  @IsUUID()
  referralId?: string;
}
