import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsISO8601,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Length,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { MAX_COLUMNS } from '../report-context';

// Spec 0041, AC-27 and API surface. The report's own filters and columns are checked against its
// definition in the service.

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class SavedSortDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  column: string;

  @ApiProperty({ enum: ['asc', 'desc'] })
  @IsIn(['asc', 'desc'])
  dir: 'asc' | 'desc';
}

export class CreateSavedReportDto {
  @ApiProperty()
  @IsString()
  @MaxLength(40)
  reportKey: string;

  @ApiProperty({ minLength: 3, maxLength: 80 })
  @Transform(trim)
  @IsString()
  @Length(3, 80)
  name: string;

  @ApiPropertyOptional({ maxLength: 200, nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(200)
  description?: string | null;

  @ApiProperty({
    description: 'The report query without columns, sort or paging',
    additionalProperties: { type: 'string' },
  })
  @IsObject()
  filters: Record<string, unknown>;

  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_COLUMNS)
  @IsString({ each: true })
  columns: string[];

  @ApiProperty({ type: SavedSortDto })
  @IsObject()
  @ValidateNested()
  @Type(() => SavedSortDto)
  sort: SavedSortDto;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  shared?: boolean;
}

export class UpdateSavedReportDto {
  @ApiProperty({ description: 'The updatedAt the caller loaded' })
  @IsISO8601()
  lastUpdatedAt: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(3, 80)
  name?: string;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(200)
  description?: string | null;

  @ApiPropertyOptional({ additionalProperties: { type: 'string' } })
  @IsOptional()
  @IsObject()
  filters?: Record<string, unknown>;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_COLUMNS)
  @IsString({ each: true })
  columns?: string[];

  @ApiPropertyOptional({ type: SavedSortDto })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => SavedSortDto)
  sort?: SavedSortDto;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  shared?: boolean;
}

export class CopySavedReportDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(3, 80)
  name?: string;
}
