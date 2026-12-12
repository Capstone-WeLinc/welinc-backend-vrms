import { IsOptional, IsString } from 'class-validator';

// The optional body of a remove. An After photo added since a finished ticket was unlocked needs
// a reason of 5 to 500 characters after trimming (spec 0019, AC-3); the service checks the length
// so the answer is its REASON_REQUIRED code. Every other remove sends no body.
export class RemoveAttachmentDto {
  @IsOptional()
  @IsString()
  reason?: string;
}
