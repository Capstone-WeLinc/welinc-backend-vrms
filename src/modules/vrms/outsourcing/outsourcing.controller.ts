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
import { ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '../../../auth/account-check';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { CurrentAbility } from '../../../auth/permissions/current-ability.decorator';
import { RequirePermission } from '../../../auth/permissions/permission.decorators';
import {
  ApiErrors,
  ApiGenericErrors,
  ApiUserToken,
} from '../../../openapi/decorators';
import {
  CloseShopJobDto,
  CloseShopJobResponse,
  JobOrderResponse,
  OutsourceContextResponse,
  SendToShopDto,
  SendToShopResponse,
} from '../dto/outsourcing.dto';
import { OutsourcingService } from './outsourcing.service';

type AuthRequest = { user: AuthUser };

/**
 * Spec 0038: outside shop jobs on a ticket. Every route also needs read access to the ticket
 * (404 otherwise); the money on a job follows ticket.outsource.costs (0038 AC-3).
 */
@ApiTags('Outside shop jobs')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/repairs')
export class OutsourcingController {
  constructor(private readonly outsourcing: OutsourcingService) {}

  // 0002 AC-15: what the Send to outside shop dialog needs
  @ApiOkResponse({ type: OutsourceContextResponse })
  @ApiErrors(404, [null])
  @ApiErrors(503, ['VMMS_UNAVAILABLE'])
  @RequirePermission('ticket.outsource')
  @Get(':id/outsource/context')
  context(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.outsourcing.context(id, ability);
  }

  // 0002 AC-16 to AC-19
  @ApiCreatedResponse({ type: SendToShopResponse })
  @ApiErrors(400, [null])
  @ApiErrors(403, [null])
  @ApiErrors(404, [null])
  @ApiErrors(409, [null, 'SHOP_NOT_LISTED', 'JOB_OPEN'])
  @ApiErrors(422, ['WRONG_STATUS'])
  @ApiErrors(503, ['VMMS_UNAVAILABLE'])
  @RequirePermission('ticket.outsource')
  @Post(':id/outsource')
  send(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SendToShopDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.outsourcing.send(id, dto, req.user, ability);
  }

  // 0002 AC-26: Retry when the job order wasn't stored at the send
  @ApiOkResponse({ type: JobOrderResponse })
  @ApiErrors(404, [null])
  @ApiErrors(503, ['STORAGE_UNAVAILABLE'])
  @RequirePermission('ticket.outsource')
  @HttpCode(200)
  @Post(':id/outsource/job-order')
  jobOrder(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.outsourcing.jobOrder(id, req.user, ability);
  }

  // 0003 AC-32 and AC-35: close the job with its receipts and final cost
  @ApiOkResponse({ type: CloseShopJobResponse })
  @ApiErrors(400, [null])
  @ApiErrors(404, [null])
  @ApiErrors(409, [null])
  @ApiErrors(422, ['WRONG_STATUS', 'WRONG_JOB_STATE', 'NO_OPEN_JOB'])
  @RequirePermission('ticket.outsource.costs')
  @HttpCode(200)
  @Post(':id/outsource/close')
  close(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CloseShopJobDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.outsourcing.close(id, dto, req.user, ability);
  }
}
