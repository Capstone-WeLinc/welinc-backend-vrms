import { IsUUID, ValidateIf } from 'class-validator';

/** Spec 0040, AC-4: the mechanic's home garage, or null to clear it. */
export class SetMechanicGarageDto {
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  garageId: string | null;
}
