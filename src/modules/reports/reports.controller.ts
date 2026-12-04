import { Controller, Get, Param, Query, Req } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '../../auth/account-check';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { CurrentAbility } from '../../auth/permissions/current-ability.decorator';
import { RequirePermission } from '../../auth/permissions/permission.decorators';
import { ApiGenericErrors, ApiUserToken } from '../../openapi/decorators';
import type { ReportQuery } from './report-context';
import { ReportsService } from './reports.service';

// Spec 0041, AC-31: reports.view opens every route; a report's extra keys are checked in the
// service (403). `catalog` is declared before `:key` so it is never read as a report key.
@ApiTags('Reports')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/reports')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @RequirePermission('reports.view')
  @Get('catalog')
  catalog(@CurrentAbility() ability: AppAbility) {
    return this.reports.catalog(ability);
  }

  @RequirePermission('reports.view')
  @Get(':key')
  preview(
    @Param('key') key: string,
    @Query() query: ReportQuery,
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.reports.preview(key, query, ability, req.user.sub);
  }
}
