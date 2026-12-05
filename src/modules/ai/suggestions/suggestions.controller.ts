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
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { CurrentAbility } from '../../../auth/permissions/current-ability.decorator';
import { RequirePermission } from '../../../auth/permissions/permission.decorators';
import { ApiGenericErrors, ApiUserToken } from '../../../openapi/decorators';
import { HintsDto } from '../dto/hints.dto';
import { SuggestDto } from '../dto/suggest.dto';
import { HintsService } from '../hints/hints.service';
import { SuggestionsService } from './suggestions.service';

type AuthRequest = { user: AuthUser };

// Spec 0042. ai.use belongs to module ai, so every route answers MODULE_DISABLED while AI is off
@ApiTags('AI Suggestions')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/ai')
export class SuggestionsController {
  constructor(
    private readonly suggestions: SuggestionsService,
    private readonly hints: HintsService,
  ) {}

  @RequirePermission('ai.use')
  @Get('tickets/:ticketId/suggestions')
  list(
    @Param('ticketId', ParseUUIDPipe) ticketId: string,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.suggestions.list(ticketId, req.user, ability);
  }

  @RequirePermission('ai.use')
  @Post('tickets/:ticketId/suggestions')
  @HttpCode(200)
  suggest(
    @Param('ticketId', ParseUUIDPipe) ticketId: string,
    @Body() dto: SuggestDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.suggestions.suggest(ticketId, dto.issueId, req.user, ability);
  }

  @RequirePermission('ai.use')
  @Post('suggestions/:id/shown')
  @HttpCode(204)
  shown(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.suggestions.shown(id, ability);
  }

  /** Known fixes and warnings while an issue is typed (AC-15, AC-16); never fails on AI. */
  @RequirePermission('ai.use')
  @Post('hints')
  @HttpCode(200)
  hint(
    @Body() dto: HintsDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.hints.hints(dto, req.user, ability);
  }
}
