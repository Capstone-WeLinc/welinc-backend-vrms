import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '../../../auth/account-check';
import {
  Authenticated,
  RequirePermission,
} from '../../../auth/permissions/permission.decorators';
import { ApiGenericErrors, ApiUserToken } from '../../../openapi/decorators';
import {
  AddEntryDto,
  CorrectEntryDto,
  EntryReasonDto,
  PauseTimeDto,
  StartTimeDto,
} from './time-log.dto';
import { TimeCorrectionsService } from './time-corrections.service';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { CurrentAbility } from '../../../auth/permissions/current-ability.decorator';
import { TimeLogService } from './time-log.service';

type AuthRequest = { user: AuthUser };

@ApiTags('Time Log')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms')
export class TimeLogController {
  constructor(
    private readonly timeLog: TimeLogService,
    private readonly corrections: TimeCorrectionsService,
  ) {}

  /** Assignment is checked by the service: nobody clocks on a ticket they aren't on (AC-4) */
  @RequirePermission('ticket.work')
  @Post('repairs/:id/time/start')
  @HttpCode(200)
  start(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StartTimeDto,
    @Req() req: AuthRequest,
  ) {
    return this.timeLog.start(id, dto, req.user);
  }

  /** Always allowed for the entry's own person: it only ends their own entry */
  @Authenticated()
  @Post('repairs/:id/time/pause')
  @HttpCode(200)
  pause(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PauseTimeDto,
    @Req() req: AuthRequest,
  ) {
    return this.timeLog.pause(id, dto, req.user);
  }

  @Authenticated()
  @Get('time/me/today')
  today(@Req() req: AuthRequest) {
    return this.timeLog.today(req.user);
  }

  /** Spec 0039, AC-27: add a missed entry for someone else */
  @RequirePermission('ticket.time.manage')
  @Post('repairs/:id/time/entries')
  add(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddEntryDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.corrections.add(id, dto, req.user, ability);
  }

  @RequirePermission('ticket.time.manage')
  @Patch('repairs/:id/time/entries/:entryId')
  correct(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('entryId', ParseUUIDPipe) entryId: string,
    @Body() dto: CorrectEntryDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.corrections.correct(id, entryId, dto, req.user, ability);
  }

  @RequirePermission('ticket.time.manage')
  @Post('repairs/:id/time/entries/:entryId/stop')
  @HttpCode(200)
  stop(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('entryId', ParseUUIDPipe) entryId: string,
    @Body() dto: EntryReasonDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.corrections.stop(id, entryId, dto, req.user, ability);
  }

  @RequirePermission('ticket.time.manage')
  @Post('repairs/:id/time/entries/:entryId/remove')
  @HttpCode(200)
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('entryId', ParseUUIDPipe) entryId: string,
    @Body() dto: EntryReasonDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.corrections.remove(id, entryId, dto, req.user, ability);
  }
}
