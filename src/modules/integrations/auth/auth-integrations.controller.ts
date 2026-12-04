import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { ServiceRoute } from '../../../auth/verify';
import { ApiErrorMap, ApiServiceToken } from '../../../openapi/decorators';
import {
  SERVICE_ROUTE_ERRORS,
  VALIDATION_ERROR,
} from '../service-route-errors';
import { OpenWorkResponse } from './open-work.dto';
import { OpenWorkService } from './open-work.service';

/**
 * Suite spec 0021: the routes welinc-auth calls. Its own service tokens only (client `auth`);
 * every answer is `no-store` (`NoStoreMiddleware`).
 */
@ApiTags('Integrations: welinc-auth')
@ApiServiceToken()
@Controller('vrms/integrations/auth')
export class AuthIntegrationsController {
  constructor(private readonly openWork: OpenWorkService) {}

  /** AC-8: the person's open repair jobs, oldest first; `total: 0` for someone VRMS doesn't know. */
  @ApiOkResponse({ type: OpenWorkResponse })
  @ApiErrorMap(SERVICE_ROUTE_ERRORS, VALIDATION_ERROR)
  @ServiceRoute('work.open.read', { clients: ['auth'] })
  @Get('people/:authUserId/open-work')
  openWorkOf(@Param('authUserId', ParseUUIDPipe) authUserId: string) {
    return this.openWork.forPerson(authUserId);
  }
}
