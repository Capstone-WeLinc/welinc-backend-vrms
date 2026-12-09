import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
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
  ApproveTransferDto,
  CreateTransferRequestDto,
  RejectTransferDto,
  TransferQueueResponse,
} from '../dto/transfer-requests.dto';
import { PickedGarageQueryDto } from '../dto/picked-garage-query.dto';
import { TicketDetailResponse } from '../repairs.response';
import { TransferRequestsService } from './transfer-requests.service';

type AuthRequest = { user: AuthUser };

/**
 * Spec 0034: a mechanic asks to hand off a ticket; someone holding ticket.assign approves or
 * rejects; the requester may withdraw. Every write answers the ticket in full so the page redraws.
 */
@ApiTags('Transfer requests')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms')
export class TransferRequestsController {
  constructor(private readonly transfers: TransferRequestsService) {}

  // AC-1 to AC-3: ticket.work, and the service checks the caller is on the ticket
  @ApiCreatedResponse({ type: TicketDetailResponse })
  @ApiErrors(400, [null])
  @ApiErrors(404, [null])
  @ApiErrors(409, ['TRANSFER_PENDING', 'TRANSFER_NOT_ALLOWED'])
  @RequirePermission('ticket.work')
  @Post('repairs/:id/transfer-requests')
  request(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateTransferRequestDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.transfers.request(id, dto, req.user, ability);
  }

  // AC-13: the dashboards' waiting requests
  @ApiOkResponse({ type: TransferQueueResponse })
  @RequirePermission('ticket.assign')
  @Get('transfer-requests')
  list(
    @CurrentAbility() ability: AppAbility,
    @Query() query: PickedGarageQueryDto,
  ) {
    return this.transfers.listWaiting(ability, query.garageId);
  }

  @ApiOkResponse({ type: TicketDetailResponse })
  @ApiErrors(400, [null])
  @ApiErrors(403, ['OWN_TRANSFER'])
  @ApiErrors(404, ['TRANSFER_NOT_FOUND'])
  @ApiErrors(409, ['TRANSFER_DECIDED'])
  @RequirePermission('ticket.assign')
  @HttpCode(200)
  @Post('transfer-requests/:id/approve')
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApproveTransferDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.transfers.approve(id, dto, req.user, ability);
  }

  @ApiOkResponse({ type: TicketDetailResponse })
  @ApiErrors(400, [null])
  @ApiErrors(403, ['OWN_TRANSFER'])
  @ApiErrors(404, ['TRANSFER_NOT_FOUND'])
  @ApiErrors(409, ['TRANSFER_DECIDED'])
  @RequirePermission('ticket.assign')
  @HttpCode(200)
  @Post('transfer-requests/:id/reject')
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectTransferDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.transfers.reject(id, dto, req.user, ability);
  }

  @ApiOkResponse({ type: TicketDetailResponse })
  @ApiErrors(404, ['TRANSFER_NOT_FOUND'])
  @ApiErrors(409, ['TRANSFER_DECIDED'])
  @RequirePermission('ticket.work')
  @HttpCode(200)
  @Post('transfer-requests/:id/withdraw')
  withdraw(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.transfers.withdraw(id, req.user, ability);
  }
}
