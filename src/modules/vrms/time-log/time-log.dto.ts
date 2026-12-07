import {
  IsBoolean,
  IsIn,
  IsISO8601,
  IsOptional,
  IsUUID,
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
