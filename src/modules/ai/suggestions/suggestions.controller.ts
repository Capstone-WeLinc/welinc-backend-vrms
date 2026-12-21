import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '../../../auth/account-check';
import type { AppAbility } from '../../../auth/permissions/ability.factory';
import { CurrentAbility } from '../../../auth/permissions/current-ability.decorator';
import { RequirePermission } from '../../../auth/permissions/permission.decorators';
import { ApiGenericErrors, ApiUserToken } from '../../../openapi/decorators';
import { DraftDto } from '../dto/draft.dto';
import { DraftsService } from '../drafts/drafts.service';
import { FlagDto, ReviewFlagsDto } from '../dto/flag.dto';
import { FlagsService } from '../flags/flags.service';
import { OutcomesQueryDto } from '../dto/outcomes-query.dto';
import { OutcomesService } from '../outcomes/outcomes.service';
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
    private readonly flags: FlagsService,
    private readonly outcomes: OutcomesService,
    private readonly drafts: DraftsService,
  ) {}

  @RequirePermission('ai.use')
  @Get('status')
  status() {
    return this.suggestions.status();
  }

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

  /** One flag per person and suggestion; changing it replaces it (AC-27). */
  @RequirePermission('ai.use')
  @Put('suggestions/:id/flag')
  flag(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: FlagDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.flags.flag(id, dto, req.user, ability);
  }

  @RequirePermission('ai.use')
  @Delete('suggestions/:id/flag')
  @HttpCode(204)
  unflag(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.flags.unflag(id, req.user, ability);
  }

  /** Keep showing or Hide, from To review (AC-27). */
  @RequirePermission('knowledge.edit')
  @Post('suggestions/:id/review')
  @HttpCode(200)
  review(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReviewFlagsDto,
    @Req() req: AuthRequest,
  ) {
    return this.flags.review(id, dto, req.user);
  }

  /** The AI tab's numbers (AC-26). */
  @RequirePermission('analytics.view')
  @Get('outcomes')
  outcomesView(@Query() query: OutcomesQueryDto) {
    return this.outcomes.outcomes(query);
  }

  /** Draft with AI (AC-20): one generation call, a never published guide through the editor. */
  @RequirePermission('knowledge.edit')
  @Post('drafts')
  @HttpCode(200)
  draft(
    @Body() dto: DraftDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.drafts.create(dto.issueIds, req.user, ability);
  }

  @RequirePermission('knowledge.edit')
  @Get('drafts/:entryId')
  draftSources(
    @Param('entryId', ParseUUIDPipe) entryId: string,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.drafts.get(entryId, ability);
  }
}
