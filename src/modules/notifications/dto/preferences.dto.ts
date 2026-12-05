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

  @ApiPropertyOptional({
    type: Boolean,
    nullable: true,
    description: 'VRMS spec 0035, AC-19: the phone push choice. Never locked',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsBoolean()
  push?: boolean | null;
}

/** VRMS spec 0035, AC-17: what the Push switch shows and its Settings default. */
export class PushChoiceReply {
  @ApiProperty({ description: 'Your choice, else the Settings default' })
  value!: boolean;
  @ApiProperty({
    description: 'The `notifications.push.<type>` setting (AC-20)',
  })
  default!: boolean;
}

export class PreferenceExampleReply {
  @ApiProperty({ example: 'REP-20261201-A1B2 closed' }) title!: string;
  @ApiProperty({ example: 'Alex Cruz verified and closed ABC 1234.' })
  message!: string;
}

export class PreferenceTypeReply {
  @ApiProperty({ example: 'ticket.verified' }) type!: string;
  @ApiProperty({ example: 'Your ticket is verified and closed' })
  label!: string;
  @ApiProperty({
    type: PreferenceExampleReply,
    description: 'The wording over made up sample data, for a preview',
  })
  example!: PreferenceExampleReply;
  @ApiProperty({
    enum: [
      'Your work',
      'Requests',
      'Verification',
      'Deadlines',
      'Other systems',
      'Reports',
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
  @ApiProperty({ type: PushChoiceReply })
  push!: PushChoiceReply;
  @ApiProperty({
    description: 'True when you have set any switch yourself',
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
    description:
      'VRMS spec 0035, AC-23: false when the server sends no phone push; the Push switches hide',
  })
  pushAvailable!: boolean;
  @ApiProperty({
    description:
      'VRMS spec 0035, AC-23a: you have at least one phone that takes pushes, so the web shows the Push column',
  })
  hasPushDevice!: boolean;
  @ApiProperty({
    type: [PreferenceTypeReply],
    description:
      'Only the types your roles can receive (AC-18); empty when nothing in VRMS notifies you',
  })
  types!: PreferenceTypeReply[];
}
