import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  ArrayMinSize,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { ReferralStatus } from '@prisma/client';
import { RequirePermission } from '../../../auth/permissions/permission.decorators';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { CurrentAbility } from '../../../auth/permissions/current-ability.decorator';
import {
  ApiErrors,
  ApiGenericErrors,
  ApiUserToken,
} from '../../../openapi/decorators';
import { commaList } from '../../vrms/dto/timeline-query.dto';
import { ReferralsService } from './referrals.service';

export class ReferralListQueryDto {
  @IsOptional()
  // One status, or several as a comma list: Accepted is OPENED_TICKET,ADDED_TO_TICKET
  @Transform(commaList)
  @ArrayMinSize(1)
  @IsIn(Object.values(ReferralStatus), { each: true })
  status?: ReferralStatus[];

  @IsOptional()
  @IsString()
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  // Spec 0046, AC-12: the top bar's picked garage
  @IsOptional()
  @IsUUID()
  garageId?: string;
}

/** Spec 0029, AC-7 and AC-11: the Referrals tab on the Repairs page. */
@ApiTags('Referrals')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/referrals')
export class ReferralsController {
  constructor(private readonly referrals: ReferralsService) {}

  @RequirePermission('integration.respond')
  @Get()
  list(
    @Query() query: ReferralListQueryDto,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.referrals.list(query, ability);
  }

  @ApiErrors(404, ['REFERRAL_NOT_FOUND'])
  @RequirePermission('integration.respond')
  @Get(':id')
  detail(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.referrals.detail(id, ability);
  }

  /** Spec 0052, AC-12: tries again the photos that could not be copied from VMMS. */
  @ApiErrors(404, ['REFERRAL_NOT_FOUND'])
  @RequirePermission('integration.respond')
  @Post(':id/photos/retry')
  @HttpCode(HttpStatus.ACCEPTED)
  retryPhotos(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.referrals.retryPhotos(id, ability);
  }
}
