import { Controller, Get, Param, Query, Req } from '@nestjs/common';
import type { AuthUser } from '../../auth/account-check';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { assertEveryGarage } from '../vrms/ticket-access';
import { CurrentAbility } from '../../auth/permissions/current-ability.decorator';
import { RequirePermission } from '../../auth/permissions/permission.decorators';
import { AnalyticsService } from './analytics.service';
import { AnalyticsNumbersService } from './analytics-numbers.service';
import type { AnalyticsQueryParams } from './analytics-numbers';
import { ApiTags } from '@nestjs/swagger';
import { ApiGenericErrors, ApiUserToken } from '../../openapi/decorators';

// Spec 0013 and spec 0043: analytics.view opens every route (module analytics); peso figures
// also need ticket.costs.view. Literal paths sit before `numbers/:key`. Spec 0046: the old
// routes (summary onward) count every garage, so until 0043 replaces them they need every garage.
@ApiTags('Analytics')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/analytics')
export class AnalyticsController {
  constructor(
    private readonly analytics: AnalyticsService,
    private readonly numbersService: AnalyticsNumbersService,
  ) {}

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

  @RequirePermission('analytics.view')
  @Get('summary')
  summary(@CurrentAbility() ability: AppAbility) {
    assertEveryGarage(ability);
    return this.analytics.summary(ability);
  }

  // Spec 0038, 0001 AC-14: In house vs outsourced, this month and last month
  @RequirePermission('analytics.view')
  @Get('outsourcing')
  outsourcing(@CurrentAbility() ability: AppAbility) {
    assertEveryGarage(ability);
    return this.analytics.outsourcing(ability);
  }

  @RequirePermission('analytics.view')
  @Get('cost-trends')
  costTrends(@CurrentAbility() ability: AppAbility) {
    assertEveryGarage(ability);
    return this.analytics.costTrends(ability);
  }

  @RequirePermission('analytics.view')
  @Get('vehicle-kpis')
  vehicleKpis(@CurrentAbility() ability: AppAbility) {
    assertEveryGarage(ability);
    return this.analytics.vehicleKpis(ability);
  }

  @RequirePermission('analytics.view')
  @Get('issue-frequency')
  issueFrequency(@CurrentAbility() ability: AppAbility) {
    assertEveryGarage(ability);
    return this.analytics.issueFrequency();
  }

  @RequirePermission('analytics.view')
  @Get('status-breakdown')
  statusBreakdown(@CurrentAbility() ability: AppAbility) {
    assertEveryGarage(ability);
    return this.analytics.statusBreakdown();
  }

  @RequirePermission('analytics.view')
  @Get('garage-costs')
  garageCosts(@CurrentAbility() ability: AppAbility) {
    assertEveryGarage(ability);
    return this.analytics.garageCosts(ability);
  }

  @RequirePermission('analytics.view')
  @Get('aging')
  aging(@CurrentAbility() ability: AppAbility) {
    assertEveryGarage(ability);
    return this.analytics.aging();
  }

  @RequirePermission('analytics.view')
  @Get('velocity')
  velocity(@CurrentAbility() ability: AppAbility) {
    assertEveryGarage(ability);
    return this.analytics.velocity();
  }
}
