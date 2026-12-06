import { OfferSource, OfferSurface } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEnum,
  IsInt,
  IsUUID,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

// Spec 0044 AC-38: one shape on every surface and inside the create, add and edit issue bodies

export class OfferDto {
  @IsUUID()
  entryId: string;

  @IsInt()
  @Min(1)
  @Max(20)
  rank: number;

  @IsEnum(OfferSource)
  source: OfferSource;

  @IsEnum(OfferSurface)
  surface: OfferSurface;
}

export class RecordOffersDto {
  @IsUUID()
  issueId: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => OfferDto)
  offers: OfferDto[];
}
