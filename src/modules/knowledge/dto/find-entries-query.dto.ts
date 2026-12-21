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

export const ENTRY_STATUS_FILTERS = [
  'ACTIVE',
  'DRAFT',
  'INACTIVE',
  'ALL',
] as const;
export type EntryStatusFilter = (typeof ENTRY_STATUS_FILTERS)[number];

export const ENTRY_SORTS = [
  'seen',
  'updated',
  'name',
  // Spec 0044, AC-8
  'used',
  // Spec 0051 AC-2: kept so saved links work; sorted as used
  'lowest_rate',
] as const;
export type EntrySort = (typeof ENTRY_SORTS)[number];

export class FindEntriesQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  @IsOptional()
  @IsUUID()
  categoryId?: string;

  // Forced to ACTIVE for a mechanic
  @IsOptional()
  @IsIn(ENTRY_STATUS_FILTERS)
  status?: EntryStatusFilter;

  @IsOptional()
  @IsIn(ENTRY_SORTS)
  sort?: EntrySort;

  // Spec 0044, AC-6: "make|model", lowercased
  @IsOptional()
  @IsString()
  @MaxLength(201)
  model?: string;

  @IsOptional()
  @IsIn(['needs-review', 'drafts', 'inactive'])
  view?: 'needs-review' | 'drafts' | 'inactive';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  page?: number;
}
