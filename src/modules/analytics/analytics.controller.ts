import { Controller, Get, Param, Query, Req } from '@nestjs/common';
import type { AuthUser } from '../../auth/account-check';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { CurrentAbility } from '../../auth/permissions/current-ability.decorator';
import { RequirePermission } from '../../auth/permissions/permission.decorators';
import { AnalyticsNumbersService } from './analytics-numbers.service';
import type { AnalyticsQueryParams } from './analytics-numbers';
import { ApiTags } from '@nestjs/swagger';
import { ApiGenericErrors, ApiUserToken } from '../../openapi/decorators';

// Spec 0043: analytics.view opens every route (module analytics); peso figures
// also need ticket.costs.view. Literal paths sit before `numbers/:key`.
@ApiTags('Analytics')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/analytics')
export class AnalyticsController {
  constructor(private readonly numbersService: AnalyticsNumbersService) {}

  @RequirePermission('analytics.view')
  @Get('choices')
  choices(
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.numbersService.choices(ability, req.user.sub);
  }

  @RequirePermission('analytics.view')
  @Get('numbers')
  numbers(
    @Query() query: AnalyticsQueryParams,
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.numbersService.numbers(query, ability, req.user.sub);
  }

  @RequirePermission('analytics.view')
  @Get('numbers/:key')
  number(
    @Param('key') key: string,
    @Query() query: AnalyticsQueryParams,
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.numbersService.number(key, query, ability, req.user.sub);
  }
}
