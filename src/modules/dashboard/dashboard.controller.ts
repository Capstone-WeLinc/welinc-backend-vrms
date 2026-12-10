import { Controller, Get, Header, Query, Req } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '../../auth/account-check';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { CurrentAbility } from '../../auth/permissions/current-ability.decorator';
import { Authenticated } from '../../auth/permissions/permission.decorators';
import {
  ApiErrors,
  ApiGenericErrors,
  ApiUserToken,
} from '../../openapi/decorators';
import { PickedGarageQueryDto } from '../vrms/dto/picked-garage-query.dto';
import { DashboardService } from './dashboard.service';
import type { DashboardResponse } from './dashboard.types';

@ApiTags('Dashboard')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/dashboard')
export class DashboardController {
  constructor(private readonly dashboard: DashboardService) {}

  @ApiErrors(400, ['VALIDATION_FAILED'])
  @ApiErrors(403, ['OTHER_GARAGE'])
  @Authenticated()
  @Get()
  @Header('Cache-Control', 'no-store')
  getDashboard(
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
    @Query() query: PickedGarageQueryDto,
  ): Promise<DashboardResponse> {
    return this.dashboard.getDashboard(req.user.sub, ability, query.garageId);
  }
}
