import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  ParseUUIDPipe,
} from '@nestjs/common';
import type { AuthUser } from '../../auth/account-check';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { CurrentAbility } from '../../auth/permissions/current-ability.decorator';
import { RequirePermission } from '../../auth/permissions/permission.decorators';
import { RepairsService } from './repairs.service';
import { TicketViewsService } from './ticket-views.service';
import { TicketRowFactsService } from './ticket-row-facts.service';
import { TicketSeenDto } from './dto/ticket-seen.dto';
import {
  DueDatePreviewResponse,
  TicketDetailResponse,
  TicketListResponse,
  TicketCreatedResponse,
  IssueFixNoteResultView,
  IssueReviewResultView,
} from './repairs.response';
import { TicketEditsService } from './ticket-edits.service';
import { TicketMoveService } from './ticket-move.service';
import { MoveGarageDto } from './dto/move-garage.dto';
import { ChecklistEditsService } from './checklist-edits.service';
import { FixNoteService } from './fix-note.service';
import { IssueReviewsService } from './issue-reviews.service';
import { FixNoteChoiceDto } from './dto/fix-note-choice.dto';
import { ReviewIssueDto } from './dto/review-issue.dto';
import { SaveChecklistDto } from './dto/save-checklist.dto';
import {
  AddIssueDto,
  EditIssueDto,
  EditTicketDetailsDto,
  SetMechanicsDto,
  TicketEditDto,
} from './dto/edit-ticket.dto';
import { AuditEventsQueryDto } from './dto/audit-events-query.dto';
import { TimelineQueryDto } from './dto/timeline-query.dto';
import { TicketTimelineService } from './ticket-timeline.service';
import { ChangeDueDateDto, ResetDueDateDto } from './dto/due-date.dto';
import { CreateRepairDto } from './dto/create-repair.dto';
import { FindRepairsQueryDto } from './dto/find-repairs-query.dto';
import { HistoryQueryDto } from './dto/history-query.dto';
import { UpdateRepairStatusDto } from './dto/update-repair-status.dto';
import { UpdateCostsDto } from './dto/update-costs.dto';
import { UnlockTicketDto } from './dto/unlock-ticket.dto';
import { StatusOverrideDto } from './dto/status-override.dto';
import { AssignMechanicsDto } from './dto/assign-mechanics.dto';
import {
  CheckIssueStepDto,
  LinkIssueKnowledgeDto,
} from './dto/link-issue-knowledge.dto';
import { ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import {
  UpcomingTripsResponse,
  VehicleScheduleQueryDto,
} from '../integrations/bms/bms-integration.dto';
import { UpcomingTripsService } from '../integrations/bms/upcoming-trips.service';
import {
  ApiErrorMap,
  ApiErrors,
  ApiGenericErrors,
  ApiUserToken,
} from '../../openapi/decorators';

type AuthRequest = { user: AuthUser };

// Spec 0011, Route to key mapping. Ownership and hidden fields come from the ability.
@ApiTags('Repair Tickets')
@ApiUserToken()
@ApiGenericErrors()
@Controller('vrms/repairs')
export class RepairsController {
  constructor(
    private readonly repairsService: RepairsService,
    private readonly editsService: TicketEditsService,
    private readonly moveService: TicketMoveService,
    private readonly checklistEdits: ChecklistEditsService,
    private readonly upcomingTrips: UpcomingTripsService,
    private readonly views: TicketViewsService,
    private readonly timeline: TicketTimelineService,
    private readonly rowFacts: TicketRowFactsService,
    private readonly issueReviews: IssueReviewsService,
    private readonly fixNotes: FixNoteService,
  ) {}

  @ApiCreatedResponse({ type: TicketCreatedResponse })
  @ApiErrors(400, [null, 'DUE_DATE_OUT_OF_RANGE', 'MECHANIC_NOT_ASSIGNABLE'])
  @ApiErrors(422, ['VEHICLE_NOT_IN_VMMS'])
  @RequirePermission('ticket.create')
  @Post()
  create(
    @Body() dto: CreateRepairDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.repairsService.create(dto, req.user, ability);
  }

  // Open tickets, scoped to what the caller may read
  @ApiOkResponse({ type: TicketListResponse })
  // Spec 0027, AC-4: an unknown view, and a view the caller can't use
  @ApiErrors(400, [null, 'VALIDATION_FAILED'])
  @RequirePermission('ticket.view', 'ticket.view_all')
  @Get()
  async findAll(
    @Query() query: FindRepairsQueryDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    const result = await this.repairsService.findAll(
      query,
      ability,
      req.user.sub,
    );
    // Spec 0035, AC-36
    const rows = await this.rowFacts.add(result.data);
    if (!query.withChanged) return { ...result, data: rows };
    // Spec 0037, AC-15: the dot, for the page's rows only
    const changed = await this.views.changedSince(
      req.user.sub,
      result.data.map((t) => t.id),
      ability,
    );
    return {
      ...result,
      data: rows.map((t) => ({
        ...t,
        changedSinceSeen: changed.has(t.id),
      })),
    };
  }

  // Repair history (closed + cancelled), scoped the same way
  @RequirePermission('ticket.view', 'ticket.view_all')
  @Get('history')
  async findHistory(
    @Query() query: HistoryQueryDto,
    @CurrentAbility() ability: AppAbility,
  ) {
    const result = await this.repairsService.findHistory(query, ability);
    return { ...result, data: await this.rowFacts.add(result.data) };
  }

  // Audit timeline, keyset paged (declared before :id)
  @RequirePermission('audit.view')
  @Get('audit-logs')
  findAuditEvents(
    @Query() query: AuditEventsQueryDto,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.repairsService.findAuditEvents(query, ability);
  }

  // Spec 0021, AC-11: the categories and their event types, for building filters
  @RequirePermission('audit.view')
  @Get('audit-logs/catalog')
  findAuditCatalog(@CurrentAbility() ability: AppAbility) {
    return this.repairsService.findAuditCatalog(ability);
  }

  // Everyone who appears in the audit log, for the Person filter
  @RequirePermission('audit.view')
  @Get('audit-logs/actors')
  findAuditActors(@CurrentAbility() ability: AppAbility) {
    return this.repairsService.findAuditActors(ability);
  }

  // Spec 0036, AC-4: the timeline's category chips, for anyone who can open a ticket (before :id)
  @RequirePermission('ticket.view', 'ticket.view_all')
  @Get('timeline/catalog')
  findTimelineCatalog(@CurrentAbility() ability: AppAbility) {
    return this.timeline.catalog(ability);
  }

  // Spec 0036, AC-1 to AC-6: one ticket's timeline; 404 when the caller can't read the ticket
  @RequirePermission('ticket.view', 'ticket.view_all')
  @Get(':id/timeline')
  findTimeline(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: TimelineQueryDto,
    @CurrentAbility() ability: AppAbility,
    @Req() req: AuthRequest,
  ) {
    return this.timeline.timeline(id, query, ability, req.user.sub);
  }

  // Spec 0029 (child 0003), AC-16: the truck's upcoming trips, read live from BMS for the new
  // ticket form and the ticket page; 200 { available: false } when BMS can't answer (before :id)
  @ApiOkResponse({ type: UpcomingTripsResponse })
  @RequirePermission('ticket.create', 'ticket.view', 'ticket.view_all')
  @Get('vehicle-schedule')
  vehicleSchedule(@Query() query: VehicleScheduleQueryDto) {
    return this.upcomingTrips.forVehicle(query.vehicleId);
  }

  // Spec 0037, AC-14: the person has seen the ticket up to this time (404 when they can't read it)
  @ApiErrors(400, [null, 'VALIDATION_FAILED'])
  @RequirePermission('ticket.view', 'ticket.view_all')
  @HttpCode(204)
  @Put(':id/seen')
  async markSeen(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TicketSeenDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ): Promise<void> {
    await this.views.markSeen(id, req.user.sub, dto.upTo, ability);
  }

  // Single repair detail; outside the caller's scope is a 403
  @ApiOkResponse({ type: TicketDetailResponse })
  @RequirePermission('ticket.view', 'ticket.view_all')
  @Get(':id')
  findOne(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.repairsService.findOne(id, ability);
  }

  // Status moves; each move's own right is checked in the service (spec 0014, AC-5, AC-6)
  @ApiOkResponse({ type: TicketDetailResponse })
  // Spec 0035 child 0002: Verify and close with an issue marked Not fixed
  @ApiErrors(409, [null, 'ISSUES_NOT_FIXED'])
  @RequirePermission('ticket.work', 'ticket.administer', 'ticket.verify')
  @Patch(':id/status')
  updateStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateRepairStatusDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.repairsService.updateStatus(id, dto, req.user, ability);
  }

  // Spec 0033: an Admin puts the ticket into another status with a reason, outside the
  // transition table. 409 with no code is the stale ticket (two overrides racing)
  @ApiOkResponse({ type: TicketDetailResponse })
  @ApiErrorMap({
    400: [null],
    404: [null],
    409: [
      null,
      'HAS_MECHANICS',
      'NO_MECHANICS',
      'OPEN_TICKET_EXISTS',
      'SAME_STATUS',
      'STATUS_CHANGED',
      'TRUCK_INACTIVE',
    ],
  })
  @RequirePermission('ticket.status.override')
  @HttpCode(200)
  @Post(':id/status-override')
  overrideStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StatusOverrideDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.repairsService.overrideStatus(id, dto, req.user, ability);
  }

  // Link, relink or unlink a known fix (spec 0007, AC-29)
  @RequirePermission('ticket.work', 'ticket.administer')
  @Patch(':id/issues/:issueId/knowledge')
  linkKnowledge(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('issueId', ParseUUIDPipe) issueId: string,
    @Body() dto: LinkIssueKnowledgeDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.repairsService.linkKnowledge(
      id,
      issueId,
      dto,
      req.user,
      ability,
    );
  }

  // Tick a known fix step (spec 0007, AC-28)
  @RequirePermission('ticket.work', 'ticket.administer')
  @Patch(':id/issues/:issueId/steps/:stepId')
  checkStep(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('issueId', ParseUUIDPipe) issueId: string,
    @Param('stepId', ParseUUIDPipe) stepId: string,
    @Body() dto: CheckIssueStepDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.repairsService.checkStep(
      id,
      issueId,
      stepId,
      dto,
      req.user,
      ability,
    );
  }

  // Spec 0035 child 0002: mark one issue Good or Not fixed, or clear it, while For verification.
  // 409 with no code is the stale ticket
  @ApiOkResponse({ type: IssueReviewResultView })
  @ApiErrorMap({
    404: [null],
    409: [null, 'TICKET_NOT_FOR_VERIFICATION'],
  })
  @RequirePermission('ticket.verify')
  @Put(':id/issues/:issueId/review')
  reviewIssue(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('issueId', ParseUUIDPipe) issueId: string,
    @Body() dto: ReviewIssueDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.issueReviews.review(id, issueId, dto, req.user, ability);
  }

  // Spec 0042, AC-22: the verifier's pick on a "What fixed it" note, AI on or off
  @ApiOkResponse({ type: IssueFixNoteResultView })
  @ApiErrorMap({
    404: [null],
    409: [null, 'NO_TIDY', 'FIX_NOTE_NOT_READY'],
  })
  @RequirePermission('ticket.verify')
  @Put(':id/issues/:issueId/fix-note')
  chooseFixNote(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('issueId', ParseUUIDPipe) issueId: string,
    @Body() dto: FixNoteChoiceDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.fixNotes.choose(id, issueId, dto, req.user, ability);
  }

  // Add, reword, remove and reorder one issue's checklist (spec 0023, AC-6)
  @RequirePermission('ticket.checklist.edit')
  @Put(':id/issues/:issueId/steps')
  saveChecklist(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('issueId', ParseUUIDPipe) issueId: string,
    @Body() dto: SaveChecklistDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.checklistEdits.save(id, issueId, dto, req.user, ability);
  }

  // Update costs (lump sum or itemized parts)
  @RequirePermission('ticket.costs.edit')
  @Patch(':id/costs')
  updateCosts(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCostsDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.repairsService.updateCosts(id, dto, req.user, ability);
  }

  // Set the full mechanic list on any open ticket (spec 0019, AC-9 to AC-12)
  @RequirePermission('ticket.assign')
  @Put(':id/assignments')
  setMechanics(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetMechanicsDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.editsService.setMechanics(id, dto, req.user, ability);
  }

  // Spec 0046, AC-17: pass the ticket to another garage, with a reason
  @RequirePermission('ticket.assign')
  @Post(':id/move-garage')
  moveGarage(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MoveGarageDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.moveService.move(id, dto, req.user, ability);
  }

  // Spec 0016, AC-17, kept as a thin alias of the PUT that adds to the current list (spec 0019)
  @RequirePermission('ticket.assign')
  @Post(':id/assignments')
  assignMechanics(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignMechanicsDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.editsService.addMechanics(id, dto, req.user, ability);
  }

  // Fix the driver, odometer, priority or account after create (spec 0019, AC-4 to AC-8)
  @RequirePermission('ticket.edit')
  @Patch(':id/details')
  editDetails(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: EditTicketDetailsDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.editsService.editDetails(id, dto, req.user, ability);
  }

  // Add an issue after create (spec 0019, AC-14)
  @RequirePermission('ticket.edit')
  @Post(':id/issues')
  addIssue(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddIssueDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.editsService.addIssue(id, dto, req.user, ability);
  }

  // Reword an issue or change its system (spec 0019, AC-15)
  @RequirePermission('ticket.edit')
  @Patch(':id/issues/:issueId')
  editIssue(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('issueId', ParseUUIDPipe) issueId: string,
    @Body() dto: EditIssueDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.editsService.editIssue(id, issueId, dto, req.user, ability);
  }

  // Remove an issue; a POST, since proxies may drop a DELETE body (spec 0019, AC-16, AC-17)
  @RequirePermission('ticket.edit')
  @Post(':id/issues/:issueId/remove')
  removeIssue(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('issueId', ParseUUIDPipe) issueId: string,
    @Body() dto: TicketEditDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.editsService.removeIssue(id, issueId, dto, req.user, ability);
  }

  // Set the due date by hand, with a reason (spec 0030, AC-8, AC-14, AC-15)
  @RequirePermission('ticket.due_date.edit')
  @Put(':id/due-date')
  @ApiOkResponse({ type: TicketDetailResponse })
  @ApiErrors(400, [null, 'DUE_DATE_OUT_OF_RANGE'])
  @ApiErrors(409, [null, 'TICKET_NOT_OPEN'])
  changeDueDate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ChangeDueDateDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.editsService.changeDueDate(id, dto, req.user, ability);
  }

  // The date a reset would set now, for the dialog's preview (spec 0030, AC-9)
  @RequirePermission('ticket.due_date.edit')
  @Get(':id/due-date/automatic')
  @ApiOkResponse({ type: DueDatePreviewResponse })
  @ApiErrors(409, ['TICKET_NOT_OPEN'])
  automaticDueDate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.editsService.automaticDueDate(id, ability);
  }

  // Put a hand set date back to automatic, with a reason (spec 0030, AC-9)
  @RequirePermission('ticket.due_date.edit')
  @Post(':id/due-date/automatic')
  @ApiOkResponse({ type: TicketDetailResponse })
  @ApiErrors(409, [null, 'TICKET_NOT_OPEN', 'NOT_MANUAL', 'SHOP_DATE'])
  resetDueDate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResetDueDateDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.editsService.resetDueDate(id, dto, req.user, ability);
  }

  // Unlock a terminal (closed/cancelled) ticket for editing
  @RequirePermission('ticket.unlock')
  @Patch(':id/unlock')
  unlockTicket(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UnlockTicketDto,
    @Req() req: AuthRequest,
    @CurrentAbility() ability: AppAbility,
  ) {
    return this.repairsService.unlockTicket(id, dto, req.user, ability);
  }
}
