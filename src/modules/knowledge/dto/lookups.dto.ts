import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Min,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

// Spec 0044, AC-42 and AC-12

export class CreateComponentDto {
  @IsUUID('all', { message: 'Choose a system.' })
  categoryId: string;

  @Transform(trim)
  @IsString()
  @Length(2, 50, { message: 'Name must be 2 to 50 characters.' })
  name: string;
}

export class UpdateComponentDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(2, 50, { message: 'Name must be 2 to 50 characters.' })
  name?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  sortOrder?: number;

  @IsISO8601()
  lastUpdatedAt: string;
}

export class SynonymGroupDto {
  @IsArray()
  @ArrayMinSize(2, { message: 'A group needs 2 to 10 words.' })
  @ArrayMaxSize(10, { message: 'A group needs 2 to 10 words.' })
  @Transform(({ value }: { value: unknown }) =>
    Array.isArray(value)
      ? [
          ...new Set(
            (value as unknown[]).map((w) =>
              typeof w === 'string'
                ? w.trim().toLowerCase().replace(/\s+/g, ' ')
                : w,
            ),
          ),
        ].filter((w) => w !== '')
      : value,
  )
  @IsString({ each: true })
  @Length(1, 40, { each: true, message: 'A word is 1 to 40 characters.' })
  words: string[];
}

export class UpdateSynonymGroupDto extends SynonymGroupDto {
  @IsISO8601()
  lastUpdatedAt: string;
}
