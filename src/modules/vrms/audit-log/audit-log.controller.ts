import {
  Controller,
  ForbiddenException,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import type { AuthUser } from '../../../auth/account-check';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { CurrentAbility } from '../../../auth/permissions/current-ability.decorator';
import { RequirePermission } from '../../../auth/permissions/permission.decorators';
import { DENIED } from '../../../auth/permissions/permissions.guard';
import {
  ApiErrors,
  ApiGenericErrors,
  ApiUserToken,
} from '../../../openapi/decorators';
import { holdsAll } from '../../reports/report-context';
import { ReportThrottlerGuard } from '../../reports/reports.guard';
import { AuditLogExportService } from './audit-log-export.service';
import {
  AuditChoicesQueryDto,
  AuditExportQueryDto,
  AuditListQueryDto,
} from './audit-log.dto';
import { AuditLogService, notAvailable } from './audit-log.service';

/** Spec 0045: the Audit log page's reads. `choices` and `export` are declared before `:id`. */
@ApiTags('Audit log')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/audit-log')
export class AuditLogController {
  constructor(
    private readonly auditLog: AuditLogService,
    private readonly files: AuditLogExportService,
  ) {}

  @ApiErrors(400, ['BAD_PERIOD', null])
  @RequirePermission('audit.view')
  @Get()
  list(
    @Query() query: AuditListQueryDto,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.auditLog.list(query, ability);
  }

  @RequirePermission('audit.view')
  @Get('choices')
  choices(
    @Query() query: AuditChoicesQueryDto,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.auditLog.choices(query.garageId, ability);
  }

  @ApiErrors(400, ['BAD_PERIOD', null])
  @ApiErrors(422, ['EXPORT_TOO_LARGE', 'PDF_TOO_MANY_ROWS'])
  @ApiErrors(429, ['EXPORT_BUSY', 'EXPORT_RATE_LIMITED'])
  @RequirePermission('audit.view')
  @UseGuards(ReportThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Get('export')
  export(
    @Query() query: AuditExportQueryDto,
    @Req() req: { user: AuthUser },
    @CurrentAbility() ability: AppAbility,
    @Res() res: Response,
  ) {
    // Two keys on `@RequirePermission` would mean either one, so the second is checked here
    if (!holdsAll(ability, ['reports.export'])) {
      throw new ForbiddenException(DENIED);
    }
    return this.files.export(query, ability, req.user, res);
  }

  @ApiErrors(404, ['AUDIT_EVENT_NOT_FOUND'])
  @RequirePermission('audit.view')
  @Get(':id')
  detail(
    // A mistyped link reads the same as a row that is gone
    @Param('id', new ParseUUIDPipe({ exceptionFactory: notAvailable }))
    id: string,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.auditLog.detail(id, ability);
  }
}
