import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';

export class HintsDto {
  @IsString()
  @MinLength(12)
  @MaxLength(500)
  text!: string;

  /** The truck, for the repeat repair warning on a form with no ticket yet. */
  @IsOptional()
  @IsUUID()
  vehicleId?: string;

  /** The existing ticket the issue is typed on (add or edit issue). */
  @IsOptional()
  @IsUUID()
  ticketId?: string;

  /** The issue being edited, left out of "already open". */
  @IsOptional()
  @IsUUID()
  issueId?: string;

  /** The other issues on an unsaved form, in order, for "already listed". */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(500, { each: true })
  draftIssues?: string[];
}
