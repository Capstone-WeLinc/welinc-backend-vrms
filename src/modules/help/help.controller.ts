import { Body, Controller, Get, Header, Patch, Req } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '../../auth/account-check';
import { Authenticated } from '../../auth/permissions/permission.decorators';
import {
  ApiErrors,
  ApiGenericErrors,
  ApiUserToken,
} from '../../openapi/decorators';
import { HelpChangeDto, HelpProgressReply } from './help.dto';
import { HelpService } from './help.service';

type AuthRequest = { user: AuthUser };

/** Spec 0054, AC-12: the caller's own first time help. Any signed in VRMS person, no key */
@ApiTags('Help')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/help')
export class HelpController {
  constructor(private readonly help: HelpService) {}

  @ApiOkResponse({ type: HelpProgressReply })
  @Authenticated()
  @Get()
  @Header('Cache-Control', 'no-store')
  view(@Req() req: AuthRequest) {
    return this.help.view(req.user.sub);
  }

  @ApiOkResponse({ type: HelpProgressReply })
  @ApiErrors(400, ['UNKNOWN_HELP_ID', 'ONE_HELP_CHANGE'])
  @Authenticated()
  @Patch()
  @Header('Cache-Control', 'no-store')
  change(@Req() req: AuthRequest, @Body() dto: HelpChangeDto) {
    return this.help.change(req.user.sub, dto);
  }
}
