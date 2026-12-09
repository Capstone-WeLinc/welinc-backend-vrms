import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsISO8601,
  IsString,
  IsUUID,
  Length,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** POST /vrms/repairs/:id/move-garage (spec 0046, AC-17) */
export class MoveGarageDto {
  @IsUUID()
  garageId: string;

  @Transform(trim)
  @IsString()
  @Length(5, 500, { message: 'Say why, in 5 to 500 characters.' })
  reason: string;

  @IsBoolean()
  keepMechanics: boolean;

  @IsISO8601()
  lastUpdatedAt: string;
}
