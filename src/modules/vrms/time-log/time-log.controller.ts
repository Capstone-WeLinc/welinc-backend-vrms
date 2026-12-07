import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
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
import { PauseTimeDto, StartTimeDto } from './time-log.dto';
import { TimeLogService } from './time-log.service';

type AuthRequest = { user: AuthUser };

@ApiTags('Time Log')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms')
export class TimeLogController {
  constructor(private readonly timeLog: TimeLogService) {}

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
}
