import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Equals, IsOptional, IsString, MaxLength } from 'class-validator';

// Spec 0054, API surface: GET and PATCH /vrms/help (AC-12)

/** Exactly one of the three; the service answers 400 for none or more than one. */
export class HelpChangeDto {
  @ApiPropertyOptional({ enum: [true], description: 'Got it (AC-6)' })
  @IsOptional()
  @Equals(true)
  dismissWelcome?: true;

  @ApiPropertyOptional({ example: 'repairs', description: 'A step id' })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  stepDone?: string;

  @ApiPropertyOptional({ example: 'dashboard', description: 'A tip id' })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  tipSeen?: string;
}

export class HelpProgressReply {
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  welcomeDismissedAt!: string | null;

  @ApiProperty({ type: [String] })
  stepsDone!: string[];

  @ApiProperty({ type: [String] })
  tipsSeen!: string[];
}
