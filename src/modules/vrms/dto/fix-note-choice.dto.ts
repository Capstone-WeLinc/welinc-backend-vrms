import { Transform } from 'class-transformer';
import {
  IsIn,
  IsString,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';

// Spec 0042, AC-22: the verifier's pick for one issue's "What fixed it" note
export class FixNoteChoiceDto {
  @IsIn(['USE', 'EDIT', 'ORIGINAL'])
  choice!: 'USE' | 'EDIT' | 'ORIGINAL';

  /** The edited text, 5 to 500 characters; only with EDIT. */
  @ValidateIf((o: FixNoteChoiceDto) => o.choice === 'EDIT')
  @IsString()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @MinLength(5)
  @MaxLength(500)
  text?: string;
}
