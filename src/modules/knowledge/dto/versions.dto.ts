import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { EntryFieldsDto } from './entry-fields.dto';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() || undefined : value;

// Spec 0044, AC-25 and AC-26

export class SaveDraftDto extends EntryFieldsDto {
  @IsInt()
  @Min(1)
  @Max(2_000_000_000)
  baseVersion: number;

  /** The draft's updatedAt as loaded; left out only when there was no draft yet. */
  @IsOptional()
  @IsISO8601()
  lastUpdatedAt?: string;
}

export class PublishEntryDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300, { message: 'What changed can be up to 300 characters.' })
  note?: string;

  /** Open Unsafe flags this version fixes. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  fixesFlagIds?: string[];

  /** The draft's updatedAt, or the never published fix's. */
  @IsISO8601()
  lastUpdatedAt: string;
}

export class RestoreVersionDto {
  @IsInt()
  @Min(1)
  @Max(2_000_000_000)
  number: number;

  @Transform(trim)
  @IsString({ message: 'Say why you restore it.' })
  @Length(1, 300, { message: 'Say why you restore it, up to 300 characters.' })
  note: string;
}
