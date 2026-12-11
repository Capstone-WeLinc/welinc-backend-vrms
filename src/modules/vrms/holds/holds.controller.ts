import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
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
  AddHoldPartsDto,
  ChangeHoldDateDto,
  ConfirmHoldDto,
  RejectHoldDto,
  ResumeHoldDto,
  StartHoldDto,
} from '../dto/holds.dto';
import { PickedGarageQueryDto } from '../dto/picked-garage-query.dto';
import { TicketDetailResponse } from '../repairs.response';
import { HoldListsService } from './hold-lists.service';
import { HoldPartsService } from './hold-parts.service';
import { HoldsService } from './holds.service';

type AuthRequest = { user: AuthUser };

/**
 * Spec 0049: a mechanic (or an approver) puts an In progress ticket on hold, an approver confirms
 * or rejects it, and someone resumes it by hand. Every write answers the ticket in full.
 */
@ApiTags('Holds')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/repairs/:id')
export class HoldsController {
  constructor(
    private readonly holds: HoldsService,
    private readonly parts: HoldPartsService,
    private readonly lists: HoldListsService,
  ) {}

  // AC-18: the hold part lines this ticket offers as cost lines; whoever may read the ticket
  @ApiErrors(404, [null])
  @RequirePermission('ticket.view', 'ticket.view_all')
  @Get('hold-parts')
  partsToAdd(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.lists.partsToAdd(id, ability);
  }

  // AC-5: an assigned caller with ticket.work, or ticket.hold.approve; the service checks which
  @ApiCreatedResponse({ type: TicketDetailResponse })
  @ApiErrors(400, ['INVALID_TRANSITION', 'VALIDATION_FAILED'])
  @ApiErrors(404, [null])
  @ApiErrors(409, [null, 'HOLD_OPEN'])
  @RequirePermission('ticket.work', 'ticket.hold.approve')
  @Post('holds')
  start(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StartHoldDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.holds.start(id, dto, req.user, ability);
  }

  // AC-10. Declared before :holdId so "current" is never read as a hold id
  @ApiOkResponse({ type: TicketDetailResponse })
  @ApiErrors(404, [null])
  @ApiErrors(409, [null, 'NO_OPEN_HOLD', 'NO_MECHANIC'])
  @RequirePermission('ticket.work', 'ticket.hold.approve')
  @HttpCode(200)
  @Post('holds/current/resume')
  resume(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResumeHoldDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.holds.resume(id, dto, req.user, ability);
  }

  // AC-13
  @ApiOkResponse({ type: TicketDetailResponse })
  @ApiErrors(400, ['VALIDATION_FAILED'])
  @ApiErrors(404, [null])
  @ApiErrors(409, [null, 'NO_OPEN_HOLD'])
  @RequirePermission('ticket.work', 'ticket.hold.approve')
  @Patch('holds/current')
  changeDate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ChangeHoldDateDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.holds.changeDate(id, dto, req.user, ability);
  }

  // AC-9
  @ApiOkResponse({ type: TicketDetailResponse })
  @ApiErrors(403, ['OWN_HOLD'])
  @ApiErrors(404, ['HOLD_NOT_FOUND'])
  @ApiErrors(409, [null, 'HOLD_DECIDED'])
  @RequirePermission('ticket.hold.approve')
  @HttpCode(200)
  @Post('holds/:holdId/confirm')
  confirm(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('holdId', ParseUUIDPipe) holdId: string,
    @Body() dto: ConfirmHoldDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.holds.confirm(id, holdId, dto, req.user, ability);
  }

  // AC-9
  @ApiOkResponse({ type: TicketDetailResponse })
  @ApiErrors(400, ['VALIDATION_FAILED'])
  @ApiErrors(403, ['OWN_HOLD'])
  @ApiErrors(404, ['HOLD_NOT_FOUND'])
  @ApiErrors(409, [null, 'HOLD_DECIDED'])
  @RequirePermission('ticket.hold.approve')
  @HttpCode(200)
  @Post('holds/:holdId/reject')
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('holdId', ParseUUIDPipe) holdId: string,
    @Body() dto: RejectHoldDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.holds.reject(id, holdId, dto, req.user, ability);
  }

  // AC-18: the parts of an ended hold become cost lines, under the costs save's rules
  @ApiOkResponse({ type: TicketDetailResponse })
  @ApiErrors(400, [null, 'VALIDATION_FAILED'])
  @ApiErrors(404, [null])
  @ApiErrors(409, [null, 'HOLD_PART_TAKEN'])
  @RequirePermission('ticket.costs.edit')
  @HttpCode(200)
  @Post('hold-parts/add')
  addParts(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddHoldPartsDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.parts.add(id, dto, req.user, ability);
  }
}

/**
 * Spec 0049, AC-23: the holds the caller may still confirm or reject, open or ended (the chief's
 * To check list on the phone).
 */
@ApiTags('Holds')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/holds')
export class HoldListsController {
  constructor(private readonly lists: HoldListsService) {}

  @RequirePermission('ticket.hold.approve')
  @Get('to-decide')
  toDecide(
    @CurrentAbility() ability: AppAbility,
    @Query() query: PickedGarageQueryDto,
  ) {
    return this.lists.toDecide(ability, query.garageId);
  }
}
