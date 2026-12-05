import { IsOptional, IsUUID } from 'class-validator';

export class SuggestDto {
  /** Absent means every issue on the ticket. */
  @IsOptional()
  @IsUUID()
  issueId?: string;
}
