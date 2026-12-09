import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID } from 'class-validator';

/**
 * Spec 0046, AC-12: the garage picked in the top bar, for the counts and lists it drives. It only
 * narrows: a garage the caller doesn't have gives an empty result.
 */
export class PickedGarageQueryDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Only this garage (the top bar picker)',
  })
  @IsOptional()
  @IsUUID()
  garageId?: string;
}
