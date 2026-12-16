import { Controller, Get, Query } from '@nestjs/common';
import {
  ApiErrorMap,
  ApiGenericErrors,
  ApiUserToken,
} from '../../openapi/decorators';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { CurrentAbility } from '../../auth/permissions/current-ability.decorator';
import { RequirePermission } from '../../auth/permissions/permission.decorators';
import { LastDriverQueryDto } from './dto/new-ticket.dto';
import { LastDriverService } from './last-driver.service';
import { LastDriverView } from './new-ticket.response';

// Spec 0052, AC-37: the new ticket form's driver prefill.
@ApiTags('Repair Tickets')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/new-ticket')
export class LastDriverController {
  constructor(private readonly lastDriver: LastDriverService) {}

  @ApiOkResponse({ type: LastDriverView })
  @ApiErrorMap({ 400: [null], 404: [null, 'REFERRAL_NOT_FOUND'] })
  @RequirePermission('ticket.create')
  @Get('last-driver')
  read(
    @Query() query: LastDriverQueryDto,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.lastDriver.read(query.vehicleId, query.referralId, ability);
  }
}
