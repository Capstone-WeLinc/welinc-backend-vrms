import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

// Spec 0044, AC-13

export class SearchQueryDto {
  @IsOptional()
  @IsString()
  @Length(1, 100)
  q?: string;

  /** Alone: search by the issue's text. With q: only its truck orders the rows. */
  @IsOptional()
  @IsUUID()
  issueId?: string;

  @IsOptional()
  @IsUUID()
  vehicleId?: string;

  @IsOptional()
  @IsUUID()
  system?: string;

  /** "make|model", lowercased, as GET entries lists them. */
  @IsOptional()
  @IsString()
  @MaxLength(201)
  model?: string;

  @IsOptional()
  @IsIn(['needs-review', 'drafts', 'inactive'])
  view?: 'needs-review' | 'drafts' | 'inactive';

  @IsOptional()
  @IsIn(['best', 'used', 'lowest_rate', 'name', 'updated'])
  sort?: 'best' | 'used' | 'lowest_rate' | 'name' | 'updated';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  page?: number;
}

// Spec 0044 AC-39: the plate search behind "Specific trucks"
export class TruckSearchDto {
  @IsOptional()
  @IsString()
  @MaxLength(20)
  q?: string;
}
