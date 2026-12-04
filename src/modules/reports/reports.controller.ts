import {
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '../../auth/account-check';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { CurrentAbility } from '../../auth/permissions/current-ability.decorator';
import { RequirePermission } from '../../auth/permissions/permission.decorators';
import { ApiGenericErrors, ApiUserToken } from '../../openapi/decorators';
import type { ReportQuery } from './report-context';
import { ReportExportService } from './report-export.service';
import { ReportLandingService } from './report-landing.service';
import { ReportThrottlerGuard } from './reports.guard';
import { ReportsService } from './reports.service';

// Spec 0041, AC-31: reports.view opens every route; a report's extra keys are checked in the
// service (403). `catalog` is declared before `:key` so it is never read as a report key.
@ApiTags('Reports')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/reports')
export class ReportsController {
  constructor(
    private readonly reports: ReportsService,
    private readonly files: ReportExportService,
    private readonly landing: ReportLandingService,
  ) {}

  @RequirePermission('reports.view')
  @Get('catalog')
  catalog(@CurrentAbility() ability: AppAbility) {
    return this.reports.catalog(ability);
  }

  @RequirePermission('reports.view')
  @Get('favorites')
  favorites(
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.landing.favorites(req.user.sub, ability);
  }

  @RequirePermission('reports.view')
  @Put('favorites/:key')
  @HttpCode(HttpStatus.NO_CONTENT)
  star(
    @Param('key') key: string,
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.landing.star(key, req.user.sub, ability);
  }

  @RequirePermission('reports.view')
  @Delete('favorites/:key')
  @HttpCode(HttpStatus.NO_CONTENT)
  unstar(@Param('key') key: string, @Req() req: { user: AuthUser }) {
    return this.landing.unstar(key, req.user.sub);
  }

  @RequirePermission('reports.view')
  @Get('exports')
  recentExports(
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.landing.recentExports(req.user.sub, ability);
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

  // AC-24: 10 exports a minute per person, counted in this replica
  @RequirePermission('reports.export')
  @UseGuards(ReportThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Get(':key/export')
  export(
    @Param('key') key: string,
    @Query() query: ReportQuery,
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
    @Res() res: Response,
  ) {
    return this.files.export(key, query, ability, req.user, res);
  }
}
