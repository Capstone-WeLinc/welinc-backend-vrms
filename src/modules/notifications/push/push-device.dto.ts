import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';

// VRMS spec 0035, API surface: PUT /vrms/notifications/push-devices and its unregister route.

/** Expo's push token: `ExponentPushToken[…]` or `ExpoPushToken[…]`. */
export const EXPO_TOKEN_PATTERN = /^Expo(nent)?PushToken\[[^\]]+\]$/;

export class UnregisterPushDeviceDto {
  @ApiProperty({ example: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]' })
  @IsString()
  @MaxLength(255)
  @Matches(EXPO_TOKEN_PATTERN, {
    message: 'expoToken must be an Expo push token',
  })
  expoToken!: string;
}

export class RegisterPushDeviceDto extends UnregisterPushDeviceDto {
  @ApiProperty({ enum: ['android', 'ios'] })
  @IsIn(['android', 'ios'])
  platform!: 'android' | 'ios';

  @ApiPropertyOptional({ example: '1.0.0' })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  appVersion?: string;

  @ApiPropertyOptional({ example: 'Pixel 7' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  deviceName?: string;
}

export class PushDeviceReply {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({
    description:
      'False when the server sends no push (no Expo access token, AC-23); the phone is registered anyway',
  })
  pushAvailable!: boolean;
}
