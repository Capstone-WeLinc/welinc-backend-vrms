import { Controller, Get, Query } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { CurrentAbility } from '../../auth/permissions/current-ability.decorator';
import { RequirePermission } from '../../auth/permissions/permission.decorators';
import {
  ApiErrorMap,
  ApiGenericErrors,
  ApiUserToken,
} from '../../openapi/decorators';
import {
  NewTicketAssigneesQueryDto,
  NewTicketTripsQueryDto,
} from './dto/new-ticket.dto';
import {
  NewTicketAssigneeView,
  NewTicketOptionsResponse,
  NewTicketTruckTripsView,
  NewTicketTruckView,
} from './new-ticket.response';
import { NewTicketService } from './new-ticket.service';

// Spec 0048: read context routes for the three-step New ticket form. Registered before
// RepairsController in VrmsModule so /vrms/repairs/new/* resolves before /vrms/repairs/:id.
@ApiTags('Repair Tickets')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/repairs/new')
export class NewTicketController {
  constructor(private readonly newTicket: NewTicketService) {}

  @ApiOkResponse({ type: NewTicketOptionsResponse })
  @RequirePermission('ticket.create')
  @Get('options')
  options(@CurrentAbility() ability: AppAbility) {
    return this.newTicket.options(ability);
  }

  @ApiOkResponse({ type: [NewTicketTruckView] })
  @RequirePermission('ticket.create')
  @Get('trucks')
  trucks(@CurrentAbility() ability: AppAbility) {
    return this.newTicket.trucks(ability);
  }

  @ApiOkResponse({ type: [NewTicketTruckTripsView] })
  @ApiErrorMap({
    400: [null],
    403: [null, 'OTHER_GARAGE'],
  })
  @RequirePermission('ticket.create')
  @Get('trips')
  trips(
    @Query() query: NewTicketTripsQueryDto,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.newTicket.trips(query.garageId, ability);
  }

  @ApiOkResponse({ type: [NewTicketAssigneeView] })
  @ApiErrorMap({
    400: [null],
    403: [null, 'OTHER_GARAGE'],
  })
  @RequirePermission('ticket.assign')
  @Get('assignees')
  assignees(
    @Query() query: NewTicketAssigneesQueryDto,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.newTicket.assignees(query, ability);
  }
}
