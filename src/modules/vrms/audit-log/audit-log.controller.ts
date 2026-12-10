import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { CurrentAbility } from '../../../auth/permissions/current-ability.decorator';
import { RequirePermission } from '../../../auth/permissions/permission.decorators';
import {
  ApiErrors,
  ApiGenericErrors,
  ApiUserToken,
} from '../../../openapi/decorators';
import { AuditChoicesQueryDto, AuditListQueryDto } from './audit-log.dto';
import { AuditLogService, notAvailable } from './audit-log.service';

/** Spec 0045: the Audit log page's reads. `choices` and `export` are declared before `:id`. */
@ApiTags('Audit log')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/audit-log')
export class AuditLogController {
  constructor(private readonly auditLog: AuditLogService) {}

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
