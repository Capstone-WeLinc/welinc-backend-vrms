import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { CurrentAbility } from '../../auth/permissions/current-ability.decorator';
import { RequirePermission } from '../../auth/permissions/permission.decorators';
import { CreateCategoryDto, UpdateCategoryDto } from './dto/category.dto';
import { CreateEntryDto } from './dto/create-entry.dto';
import { UpdateEntryDto } from './dto/entry-fields.dto';
import { FindEntriesQueryDto } from './dto/find-entries-query.dto';
import { ListCategoriesQueryDto } from './dto/list-categories-query.dto';
import { UpdateEntryStatusDto } from './dto/update-entry-status.dto';
import {
  CreateSuggestionDto,
  DismissGroupDto,
  ResolveSuggestionDto,
} from './dto/suggestion.dto';
import {
  PublishEntryDto,
  RestoreVersionDto,
  SaveDraftDto,
} from './dto/versions.dto';
import { KnowledgeVersionsService } from './knowledge-versions.service';
import {
  CreateComponentDto,
  SynonymGroupDto,
  UpdateComponentDto,
  UpdateSynonymGroupDto,
} from './dto/lookups.dto';
import { KnowledgeLookupsService } from './knowledge-lookups.service';
import { SearchQueryDto, TruckSearchDto } from './dto/search-query.dto';
import { ClearFeedbackDto, CreateFeedbackDto } from './dto/feedback.dto';
import { KnowledgeFeedbackService } from './knowledge-feedback.service';
import {
  DecideChangeDto,
  MarkReviewedDto,
  ReviewQueryDto,
} from './dto/review.dto';
import { KnowledgeReviewService } from './knowledge-review.service';
import { PeriodQueryDto, UsageQueryDto } from './dto/period-query.dto';
import { RecordOffersDto } from './dto/offers.dto';
import { KnowledgeOffersService } from './knowledge-offers.service';
import { KnowledgeSearchService } from './knowledge-search.service';
import { JwtUser } from './knowledge-actor';
import { KnowledgeCategoriesService } from './knowledge-categories.service';
import { KnowledgeEntriesService } from './knowledge-entries.service';
import { KnowledgeEntryEditorService } from './knowledge-entry-editor.service';
import { KnowledgeSuggestionsService } from './knowledge-suggestions.service';
import { ApiTags } from '@nestjs/swagger';
import { ApiGenericErrors, ApiUserToken } from '../../openapi/decorators';

type AuthRequest = { user: JwtUser };

// Spec 0007, API surface, on the spec 0011 keys: reads need knowledge.view, writes knowledge.edit.
@ApiTags('Knowledge Base')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/knowledge')
export class KnowledgeController {
  constructor(
    private readonly categories: KnowledgeCategoriesService,
    private readonly entries: KnowledgeEntriesService,
    private readonly editor: KnowledgeEntryEditorService,
    private readonly suggestions: KnowledgeSuggestionsService,
    private readonly versions: KnowledgeVersionsService,
    private readonly lookups: KnowledgeLookupsService,
    private readonly searching: KnowledgeSearchService,
    private readonly offers: KnowledgeOffersService,
    private readonly feedback: KnowledgeFeedbackService,
    private readonly review: KnowledgeReviewService,
  ) {}

  // ── Categories ──────────────────────────────────────────────────────────
  // A lookup list since spec 0012 (AC-19): readable with config.read, so the repair form's System
  // list works while the knowledge base is off, and edited with lookups.manage.

  @RequirePermission('config.read')
  @Get('categories')
  listCategories(
    @Query() query: ListCategoriesQueryDto,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.categories.list(query, ability);
  }

  @RequirePermission('lookups.manage')
  @Post('categories')
  createCategory(@Body() dto: CreateCategoryDto, @Req() req: AuthRequest) {
    return this.categories.create(dto, req.user);
  }

  @RequirePermission('lookups.manage')
  @Patch('categories/:id')
  updateCategory(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCategoryDto,
    @Req() req: AuthRequest,
  ) {
    return this.categories.update(id, dto, req.user);
  }

  // ── Components and search words (spec 0044, AC-12, AC-42) ─────────────────

  @RequirePermission('config.read')
  @Get('components')
  listComponents() {
    return this.lookups.components();
  }

  @RequirePermission('lookups.manage')
  @Post('components')
  createComponent(@Body() dto: CreateComponentDto, @Req() req: AuthRequest) {
    return this.lookups.createComponent(dto, req.user);
  }

  @RequirePermission('lookups.manage')
  @Patch('components/:id')
  updateComponent(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateComponentDto,
    @Req() req: AuthRequest,
  ) {
    return this.lookups.updateComponent(id, dto, req.user);
  }

  @RequirePermission('config.read')
  @Get('synonyms')
  listSynonyms() {
    return this.lookups.synonyms();
  }

  @RequirePermission('lookups.manage')
  @Post('synonyms')
  createSynonyms(@Body() dto: SynonymGroupDto, @Req() req: AuthRequest) {
    return this.lookups.createSynonyms(dto, req.user);
  }

  @RequirePermission('lookups.manage')
  @Patch('synonyms/:id')
  updateSynonyms(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSynonymGroupDto,
    @Req() req: AuthRequest,
  ) {
    return this.lookups.updateSynonyms(id, dto, req.user);
  }

  @RequirePermission('lookups.manage')
  @Delete('synonyms/:id')
  @HttpCode(204)
  deleteSynonyms(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthRequest,
  ) {
    return this.lookups.deleteSynonyms(id, req.user);
  }

  // ── Search (spec 0044, AC-11, AC-13) ──────────────────────────────────────

  @RequirePermission('knowledge.view')
  @Get('search')
  search(
    @Query() query: SearchQueryDto,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.searching.search(query, ability);
  }

  @RequirePermission('knowledge.edit')
  @Get('trucks')
  searchTrucks(@Query() query: TruckSearchDto) {
    return this.searching.trucks(query.q);
  }

  // ── Offers (spec 0044, AC-38) ───────────────────────────────────────────

  @RequirePermission('knowledge.view')
  @Post('offers')
  @HttpCode(204)
  async recordOffers(
    @Body() dto: RecordOffersDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    await this.offers.record(dto, req.user, ability);
  }

  // ── Feedback (spec 0044, AC-31 to AC-33) ─────────────────────────────────

  @RequirePermission('knowledge.suggest')
  @Post('feedback')
  createFeedback(
    @Body() dto: CreateFeedbackDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.feedback.create(dto, req.user, ability);
  }

  @RequirePermission('knowledge.edit')
  @Post('feedback/:id/clear')
  @HttpCode(200)
  clearFeedback(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ClearFeedbackDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.feedback.clear(id, dto, req.user, ability);
  }

  // ── Review (spec 0044, AC-27 to AC-30) ────────────────────────────────────

  @RequirePermission('knowledge.edit')
  @Get('review')
  listReview(
    @Query() query: ReviewQueryDto,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.review.list(query.type, query.page ?? 1, ability);
  }

  @RequirePermission('knowledge.edit')
  @Get('review/count')
  reviewCount() {
    return this.review.count();
  }

  @RequirePermission('knowledge.edit')
  @Post('entries/:id/reviewed')
  @HttpCode(200)
  markReviewed(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MarkReviewedDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.review.markReviewed(id, dto, req.user, ability);
  }

  @RequirePermission('knowledge.edit')
  @Post('ticket-changes/decide')
  @HttpCode(200)
  decideChange(@Body() dto: DecideChangeDto, @Req() req: AuthRequest) {
    return this.review.decide(dto, req.user);
  }

  // ── Entries ─────────────────────────────────────────────────────────────

  @RequirePermission('knowledge.view')
  @Get('entries')
  listEntries(
    @Query() query: FindEntriesQueryDto,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.entries.list(query, ability);
  }

  @RequirePermission('knowledge.edit')
  @Post('entries')
  createEntry(
    @Body() dto: CreateEntryDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.editor.create(dto, req.user, ability);
  }

  // Before entries/:id, so "options" never reaches the UUID pipe
  @RequirePermission('knowledge.view')
  @Get('entries/options')
  entryOptions(@CurrentAbility() ability: AppAbility) {
    return this.entries.options(ability);
  }

  @RequirePermission('knowledge.view')
  @Get('entries/:id')
  findEntry(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: PeriodQueryDto,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.entries.findOne(id, ability, query.period);
  }

  @RequirePermission('knowledge.edit')
  @Get('entries/:id/usage')
  usage(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: UsageQueryDto,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.entries.usage(id, query.period ?? '12m', query, ability);
  }

  @RequirePermission('knowledge.edit')
  @Patch('entries/:id')
  updateEntry(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateEntryDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.editor.update(id, dto, req.user, ability);
  }

  @RequirePermission('knowledge.publish')
  @Patch('entries/:id/status')
  setEntryStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateEntryStatusDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.editor.setStatus(id, dto, req.user, ability);
  }

  @RequirePermission('knowledge.edit')
  @Get('entries/:id/changes')
  entryChanges(@Param('id', ParseUUIDPipe) id: string) {
    return this.editor.changes(id);
  }

  // ── Drafts and versions (spec 0044, AC-18, AC-25, AC-26) ──────────────────

  @RequirePermission('knowledge.edit')
  @Get('entries/:id/draft')
  getDraft(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.versions.draft(id, ability);
  }

  @RequirePermission('knowledge.edit')
  @Put('entries/:id/draft')
  saveDraft(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SaveDraftDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.versions.saveDraft(id, dto, req.user, ability);
  }

  @RequirePermission('knowledge.edit')
  @Delete('entries/:id/draft')
  @HttpCode(204)
  discardDraft(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.versions.discardDraft(id, req.user, ability);
  }

  @RequirePermission('knowledge.publish')
  @Post('entries/:id/publish')
  publishEntry(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PublishEntryDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.versions.publish(id, dto, req.user, ability);
  }

  @RequirePermission('knowledge.publish')
  @Post('entries/:id/restore')
  restoreEntry(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RestoreVersionDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.versions.restore(id, dto, req.user, ability);
  }

  @RequirePermission('knowledge.edit')
  @Get('entries/:id/versions')
  entryVersions(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.versions.versions(id, ability);
  }

  @RequirePermission('knowledge.edit')
  @Get('entries/:id/versions/:number')
  entryVersion(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('number', ParseIntPipe) number: number,
    @CurrentAbility() ability: AppAbility,
    @Query('compare') compare?: string,
  ) {
    return this.versions.version(id, number, compare === 'current', ability);
  }

  // ── Suggestions (AC-32 to AC-36) ────────────────────────────────────────

  @RequirePermission('knowledge.edit')
  @Get('suggestions')
  listSuggestions(@CurrentAbility() ability: AppAbility) {
    return this.suggestions.list(ability);
  }

  // Before suggestions/:id
  @RequirePermission('knowledge.edit')
  @Get('suggestions/count')
  suggestionCount() {
    return this.suggestions.count();
  }

  @RequirePermission('knowledge.edit')
  @Post('suggestions/dismiss-group')
  dismissGroup(@Body() dto: DismissGroupDto) {
    return this.suggestions.dismissGroup(dto);
  }

  @RequirePermission('knowledge.suggest')
  @Post('suggestions')
  createSuggestion(
    @Body() dto: CreateSuggestionDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.suggestions.create(dto, req.user, ability);
  }

  @RequirePermission('knowledge.edit')
  @Patch('suggestions/:id')
  resolveSuggestion(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResolveSuggestionDto,
    @Req() req: AuthRequest,
  ) {
    return this.suggestions.resolve(id, dto, req.user);
  }
}
