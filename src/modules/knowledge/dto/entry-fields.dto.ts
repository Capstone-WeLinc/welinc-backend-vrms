import { plainToInstance, Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsEnum,
  IsInt,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateBy,
  ValidateNested,
  ValidationOptions,
} from 'class-validator';
import { RepairPriority } from '@prisma/client';

// Spec 0007, AC-18: the same limits the editor form shows.

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Trims every row and drops the empty ones before the limits are checked. */
const cleanList = ({ value }: { value: unknown }) =>
  Array.isArray(value)
    ? (value as unknown[])
        .map((v) => (typeof v === 'string' ? v.trim() : v))
        .filter((v) => v !== '')
    : value;

/** Empty text means "no value". */
const blankToNull = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  return t === '' ? null : t;
};

/** 0.25, 0.5, 0.75 and so on: estimated hours and hours spent (spec 0007, AC-18, AC-30). */
export function IsQuarterStep(message: string, options?: ValidationOptions) {
  return ValidateBy(
    {
      name: 'isQuarterStep',
      validator: {
        validate: (value: unknown) =>
          typeof value === 'number' && Number.isInteger(value * 4),
        defaultMessage: () => message,
      },
    },
    options,
  );
}

export class PartLineDto {
  @IsOptional()
  @IsUUID()
  id?: string;

  @Transform(trim)
  @IsString()
  @Length(2, 100, { message: 'Each part must be 2 to 100 characters.' })
  name: string;

  @IsOptional()
  @IsInt({ message: 'Quantity must be a whole number.' })
  @Min(1, { message: 'Quantity must be 1 to 99.' })
  @Max(99, { message: 'Quantity must be 1 to 99.' })
  quantity?: number;

  @IsOptional()
  @Transform(blankToNull)
  @IsString()
  @MaxLength(60, { message: 'A part number can be up to 60 characters.' })
  partNumber?: string | null;

  @IsOptional()
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'Unit cost must be an amount.' },
  )
  @Min(0.01, { message: 'Unit cost must be at least 0.01.' })
  @Max(999999.99, { message: 'Unit cost can be up to 999,999.99.' })
  estimatedUnitCost?: number | null;
}

export class TruckModelDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  make?: string | null;

  @Transform(trim)
  @IsString()
  @Length(1, 100)
  model: string;
}

/** Drops empty rows and turns each row into a PartLineDto. */
function partLines(value: unknown) {
  if (!Array.isArray(value)) return value;
  return (value as unknown[])
    .map((v) => (typeof v === 'string' ? { name: v } : v))
    .filter(
      (v) =>
        !(
          v &&
          typeof v === 'object' &&
          !String((v as PartLineDto).name).trim()
        ),
    )
    .map((v) => plainToInstance(PartLineDto, v));
}

export class EntryFieldsDto {
  @Transform(trim)
  @IsString()
  @Length(3, 100, { message: 'Name must be 3 to 100 characters.' })
  name: string;

  @IsUUID('all', { message: 'Choose a category.' })
  categoryId: string;

  @IsEnum(RepairPriority, { message: 'Choose a suggested priority.' })
  suggestedPriority: RepairPriority;

  @IsOptional()
  @IsNumber({}, { message: 'Estimated hours must be a number.' })
  @Min(0.25, { message: 'Estimated hours must be 0.25 to 200.' })
  @Max(200, { message: 'Estimated hours must be 0.25 to 200.' })
  @IsQuarterStep('Estimated hours go in steps of 0.25.')
  estimatedHours?: number | null;

  @Transform(trim)
  @IsString()
  @Length(10, 1000, { message: 'Symptoms must be 10 to 1000 characters.' })
  symptoms: string;

  @IsOptional()
  @Transform(blankToNull)
  @IsString()
  @MaxLength(1000, {
    message: 'The description template can be up to 1000 characters.',
  })
  descriptionTemplate?: string | null;

  @IsOptional()
  @Transform(blankToNull)
  @IsString()
  @MaxLength(500, { message: 'Safety notes can be up to 500 characters.' })
  safetyNotes?: string | null;

  @Transform(cleanList)
  @IsArray()
  @ArrayMinSize(1, { message: 'Add at least one fix step.' })
  @ArrayMaxSize(20, { message: 'An entry can have up to 20 fix steps.' })
  @IsString({ each: true })
  @Length(3, 300, {
    each: true,
    message: 'Each fix step must be 3 to 300 characters.',
  })
  steps: string[];

  // Spec 0044, AC-22: part lines. A plain string (spec 0007's shape) is read as the name
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => partLines(value))
  @IsArray()
  @ArrayMaxSize(20, { message: 'An entry can have up to 20 parts.' })
  @ValidateNested({ each: true })
  parts?: PartLineDto[];

  // Spec 0044, AC-42 and AC-43. Left out keeps what the fix has
  @IsOptional()
  @IsUUID('all', { message: 'Choose a component.' })
  componentId?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10, { message: 'Pick up to 10 truck models.' })
  @ValidateNested({ each: true })
  @Type(() => TruckModelDto)
  truckModels?: TruckModelDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10, { message: 'Pick up to 10 trucks.' })
  @ArrayUnique()
  @IsUUID('all', { each: true })
  vehicleIds?: string[];
}

export class UpdateEntryDto extends EntryFieldsDto {
  // The updatedAt the editor loaded; a different one on the server is a 409 (AC-20).
  @IsISO8601()
  lastUpdatedAt: string;
}
