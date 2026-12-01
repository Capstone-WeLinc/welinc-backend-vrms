import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';

// Spec 0031, API surface: GET and PUT /vrms/notifications/preferences (AC-18, AC-19).

/**
 * One type's change. A field left out stays as it is, `null` clears the stored choice so the
 * default applies again, and a boolean stores the choice as set (even when it equals the default).
 */
export class PreferenceChangeDto {
  @ApiProperty({ example: 'ticket.verified' })
  @IsString()
  @MaxLength(50)
  type!: string;

  @ApiPropertyOptional({ type: Boolean, nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsBoolean()
  bell?: boolean | null;

  @ApiPropertyOptional({ type: Boolean, nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsBoolean()
  email?: boolean | null;
}

export class PreferenceTypeReply {
  @ApiProperty({ example: 'ticket.verified' }) type!: string;
  @ApiProperty({ example: 'Your ticket is verified and closed' })
  label!: string;
  @ApiProperty({
    enum: [
      'Your work',
      'Requests',
      'Verification',
      'Deadlines',
      'Other systems',
    ],
  })
  group!: string;
  @ApiProperty({ description: 'What the Bell switch shows' }) bell!: boolean;
  @ApiProperty({
    enum: ['all', 'assigned', 'none'],
    description:
      'Worked out for you. `all`: always on for your own work (also `ticket.overdue` when you get it only as an assigned mechanic). `assigned`: `ticket.overdue` when you are both a mechanic and a verifier, off only for alerts you get as a verifier. `none`: free.',
  })
  bellLocked!: 'all' | 'assigned' | 'none';
  @ApiProperty({
    description:
      'What the Email switch shows: your choice, else the Settings default. Email only goes out when `emailAvailable` is true.',
  })
  email!: boolean;
  @ApiProperty({ description: 'The Settings default for this type (AC-20)' })
  emailDefault!: boolean;
  @ApiProperty({
    description: 'True when you have set either switch yourself',
  })
  customized!: boolean;
}

export class PreferencesReply {
  @ApiProperty({
    description:
      'False when the server has no notification sender (AC-26): the Email switches are disabled',
  })
  emailAvailable!: boolean;
  @ApiProperty({
    type: [PreferenceTypeReply],
    description:
      'Only the types your roles can receive (AC-18); empty when nothing in VRMS notifies you',
  })
  types!: PreferenceTypeReply[];
}
