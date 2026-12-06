import { ArrayMaxSize, ArrayMinSize, IsArray, IsUUID } from 'class-validator';

// POST /vrms/ai/drafts (spec 0042, AC-20)
export class DraftDto {
  /** The group's issues, or the one closed issue. The newest 20 with a checked note are used. */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  issueIds: string[];
}
