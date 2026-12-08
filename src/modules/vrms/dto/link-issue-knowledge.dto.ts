import {
  IsBoolean,
  IsISO8601,
  IsOptional,
  IsUUID,
  ValidateIf,
} from 'class-validator';

// Spec 0007, AC-29: link, relink (an entry id) or unlink (null) one issue's known fix.
export class LinkIssueKnowledgeDto {
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  knowledgeEntryId: string | null;

  @IsISO8601()
  lastUpdatedAt: string;

  // Spec 0044 AC-35: Update checklist, the same fix at its latest version
  @IsOptional()
  @IsBoolean()
  refresh?: boolean;

  /** Spec 0042, AC-11: Use this fix on an AI suggestion; stamps it accepted with the link. */
  @IsOptional()
  @IsUUID()
  suggestionId?: string;
}

// Spec 0007, AC-28: tick or untick one copied step.
export class CheckIssueStepDto {
  /** Spec 0039, AC-20: the phone's tap time, so a tick made offline keeps its place */
  @IsOptional()
  @IsISO8601()
  at?: string;

  @IsBoolean()
  checked: boolean;
}
