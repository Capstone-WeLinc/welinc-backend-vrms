import {
  IsBoolean,
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

const SOURCES = ['PHONE', 'WEB'] as const;
export type ClientSource = (typeof SOURCES)[number];

export class StartTimeDto {
  /** Made by the client, so a start sent twice makes one entry (spec 0039, AC-5) */
  @IsUUID()
  entryId: string;

  /** When the clock starts. Leave it out for now */
  @IsOptional()
  @IsISO8601()
  at?: string;

  /** A start put back to an earlier time on purpose (AC-18, AC-19) */
  @IsOptional()
  @IsBoolean()
  backdated?: boolean;

  /** With `backdated`: when the person tapped, for a start sent later */
  @IsOptional()
  @IsISO8601()
  tappedAt?: string;

  @IsIn(SOURCES)
  source: ClientSource;
}

export class PauseTimeDto {
  @IsUUID()
  entryId: string;

  @IsOptional()
  @IsISO8601()
  at?: string;

  @IsIn(SOURCES)
  source: ClientSource;
}

/** Spec 0039, AC-27: every fix says why (5 to 500 characters, checked after trimming) */
export class EntryReasonDto {
  @IsString()
  @MaxLength(500)
  reason: string;
}

export class AddEntryDto extends EntryReasonDto {
  @IsUUID()
  mechanicId: string;

  @IsISO8601()
  startedAt: string;

  @IsISO8601()
  endedAt: string;
}

export class CorrectEntryDto extends EntryReasonDto {
  @IsOptional()
  @IsISO8601()
  startedAt?: string;

  @IsOptional()
  @IsISO8601()
  endedAt?: string;
}
