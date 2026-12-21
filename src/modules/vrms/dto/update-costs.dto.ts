import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsInt,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  IsArray,
  ValidateNested,
  Max,
  Min,
  MaxLength,
} from 'class-validator';
import { Type } from 'class-transformer';
import { AMOUNT_TOO_BIG, MAX_AMOUNT } from '../ticket-total';
import { MAX_SHOP_AMOUNT } from './outsourcing.dto';

export class RepairPartDto {
  @IsString()
  @MaxLength(255)
  description: string;

  @IsNumber()
  @Min(0)
  @Max(MAX_AMOUNT, { message: AMOUNT_TOO_BIG })
  unitCost: number;

  @IsInt({ message: 'Quantity must be a whole number.' })
  @Min(1)
  @Max(999_999, { message: 'Enter a quantity of 999,999 or less.' })
  quantity: number;

  // Spec 0044 AC-24: the guide's part line this row came from; kept when costs are edited by hand
  @IsOptional()
  @IsUUID()
  knowledgeEntryPartId?: string;

  // Spec 0051, AC-12: the Parts list value picked; sent back on every loaded line so a hand edit
  // keeps the link. Left out, an exact name links by itself (AC-11)
  @ApiPropertyOptional({ format: 'uuid', description: 'A part list value' })
  @IsOptional()
  @IsUUID()
  partId?: string;
}

export class UpdateCostsDto {
  @IsBoolean()
  isLumpSum: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_AMOUNT, { message: AMOUNT_TOO_BIG })
  partsCost?: number; // used in lump sum mode

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_AMOUNT, { message: AMOUNT_TOO_BIG })
  laborCost?: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => RepairPartDto)
  parts?: RepairPartDto[]; // used in itemized mode

  // Spec 0038, 0003 AC-39: corrects what the outside shops charged. Left out, it stays as it is
  @ApiPropertyOptional({
    type: Number,
    minimum: 0.01,
    maximum: MAX_SHOP_AMOUNT,
    description:
      "PHP, all of the ticket's closed shop jobs. Only while can.editShopCost: a finished ticket with a closed shop job, unlocked; needs ticket.outsource.costs too",
  })
  @IsOptional()
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'Enter the outside shop cost from the receipt.' },
  )
  @IsPositive({ message: 'Enter the outside shop cost from the receipt.' })
  @Max(MAX_SHOP_AMOUNT)
  outsourcedCost?: number;

  // Required, so a costs save runs the stale check (spec 0014, AC-12)
  @IsISO8601()
  lastUpdatedAt: string;
}
