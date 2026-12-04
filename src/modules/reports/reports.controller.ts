import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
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
import {
  CopySavedReportDto,
  CreateSavedReportDto,
  UpdateSavedReportDto,
} from './dto/saved-report.dto';
import {
  CreateSubscriptionDto,
  UpdateSubscriptionDto,
} from './dto/subscription.dto';
import { ReportExportService } from './report-export.service';
import { ReportLandingService } from './report-landing.service';
import { ReportThrottlerGuard } from './reports.guard';
import { ReportsService } from './reports.service';
import { SavedReportsService } from './saved-reports.service';
import { SubscriptionsService } from './subscriptions.service';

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
    private readonly saved: SavedReportsService,
    private readonly subscriptions: SubscriptionsService,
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
  @Get('saved')
  savedList(
    @Query('scope') scope: string | undefined,
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.saved.list(scope, req.user.sub, ability);
  }

  @RequirePermission('reports.view')
  @Post('saved')
  createSaved(
    @Body() dto: CreateSavedReportDto,
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.saved.create(dto, req.user, ability);
  }

  @RequirePermission('reports.view')
  @Get('saved/:id')
  getSaved(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.saved.get(id, req.user.sub, ability);
  }

  @RequirePermission('reports.view')
  @Patch('saved/:id')
  updateSaved(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSavedReportDto,
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.saved.update(id, dto, req.user, ability);
  }

  @RequirePermission('reports.view')
  @Post('saved/:id/copy')
  copySaved(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CopySavedReportDto,
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.saved.copy(id, dto.name, req.user, ability);
  }

  @RequirePermission('reports.view')
  @Delete('saved/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeSaved(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.saved.remove(id, req.user, ability);
  }

  @RequirePermission('reports.view')
  @Get('subscriptions')
  subscriptionList(
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.subscriptions.list(req.user.sub, ability);
  }

  @RequirePermission('reports.view')
  @Post('subscriptions')
  subscribe(
    @Body() dto: CreateSubscriptionDto,
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.subscriptions.create(dto, req.user.sub, ability);
  }

  @RequirePermission('reports.view')
  @Patch('subscriptions/:id')
  updateSubscription(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSubscriptionDto,
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.subscriptions.update(id, dto, req.user.sub, ability);
  }

  @RequirePermission('reports.view')
  @Delete('subscriptions/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  unsubscribe(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: { user: AuthUser },
  ) {
    return this.subscriptions.remove(id, req.user.sub);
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
