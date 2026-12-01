import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/** Spec 0036, AC-8: 20 per page unless asked, never more than 50. */
export const VEHICLE_HISTORY_PAGE = 20;
export const HISTORY_VIEWS = ['repairs', 'all'] as const;
export type HistoryView = (typeof HISTORY_VIEWS)[number];

// GET /vrms/vehicles/:id/history
export class VehicleHistoryQueryDto {
  // AC-10: `all` adds the availability changes, for full readers only
  @IsOptional()
  @IsIn(HISTORY_VIEWS, { message: 'view must be repairs or all' })
  view?: HistoryView;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;

  // Opaque position from the previous page's nextCursor
  @IsOptional()
  @IsString()
  @MaxLength(200)
  cursor?: string;
}
