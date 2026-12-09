import { ArrayMaxSize, IsArray, IsUUID } from 'class-validator';

/** Spec 0046, AC-7: the garages a limited person handles (empty clears them). */
export class SetPersonGaragesDto {
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  garageIds: string[];
}
