import { Body, Controller, Get, Post, Req } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '../../../auth/account-check';
import { RequirePermission } from '../../../auth/permissions/permission.decorators';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { CurrentAbility } from '../../../auth/permissions/current-ability.decorator';
import {
  ApiErrors,
  ApiGenericErrors,
  ApiUserToken,
} from '../../../openapi/decorators';
import {
  CreateRegisterRequestDto,
  RegisterRequestListResponse,
  RegisterRequestView,
} from './register-requests.dto';
import { RegisterRequestsService } from './register-requests.service';

type AuthRequest = { user: AuthUser };

/** Spec 0029 (child 0005), AC-32: "Ask VMMS to add it" on the new ticket form. */
@ApiTags('Register requests')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/register-requests')
export class RegisterRequestsController {
  constructor(private readonly requests: RegisterRequestsService) {}

  @ApiOkResponse({ type: RegisterRequestListResponse })
  @RequirePermission('ticket.create')
  @Get()
  async list(
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ): Promise<RegisterRequestListResponse> {
    return {
      items: await this.requests.list(undefined, new Date(), {
        ability,
        userId: req.user.sub,
      }),
    };
  }

  @ApiCreatedResponse({ type: RegisterRequestView })
  @ApiErrors(400, [null])
  @ApiErrors(403, ['OTHER_GARAGE'])
  @ApiErrors(404, ['GARAGE_NOT_FOUND'])
  @ApiErrors(409, ['REGISTER_REQUEST_PENDING', 'VEHICLE_EXISTS'])
  @RequirePermission('ticket.create')
  @Post()
  create(
    @Body() dto: CreateRegisterRequestDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.requests.create(dto, req.user, ability);
  }
}
