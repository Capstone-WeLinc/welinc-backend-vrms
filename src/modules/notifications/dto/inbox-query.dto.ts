import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/** `GET /vrms/notifications/inbox` (spec 0031, API surface). */
export class InboxQueryDto {
  @ApiPropertyOptional({ enum: ['flat', 'grouped'], default: 'flat' })
  @IsOptional()
  @IsIn(['flat', 'grouped'])
  view?: 'flat' | 'grouped';

  @ApiPropertyOptional({
    enum: ['unread', 'all'],
    description:
      'Default `all` for the flat view, `unread` for the grouped view',
  })
  @IsOptional()
  @IsIn(['unread', 'all'])
  filter?: 'unread' | 'all';

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Flat view only: pages the items of one ticket (one group)',
  })
  @IsOptional()
  @IsUUID()
  ticketId?: string;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: 100,
    description: 'Default 30 flat, 20 grouped',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({ description: 'The `nextCursor` of the previous page' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  cursor?: string;
}
