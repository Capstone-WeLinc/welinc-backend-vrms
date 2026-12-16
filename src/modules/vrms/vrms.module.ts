import { FixNoteService } from './fix-note.service';
import { IssueReviewsService } from './issue-reviews.service';
import { Module } from '@nestjs/common';
import SharedModule from '../../shared/shared.module';
import { AiModule } from '../ai/ai.module';
import { IntegrationsModule } from '../integrations/integrations.module';
import { TicketViewsService } from './ticket-views.service';
import { TicketRowFactsService } from './ticket-row-facts.service';
import { TicketViewsRetentionJob } from './ticket-views-retention.job';
import { RepairsController } from './repairs.controller';
import { NewTicketController } from './new-ticket.controller';
import { NewTicketService } from './new-ticket.service';
import { LastDriverController } from './last-driver.controller';
import { LastDriverService } from './last-driver.service';
import { NavCountsController } from './nav-counts.controller';
import { KnowledgeModule } from '../knowledge/knowledge.module';
import { NavCountsService } from './nav-counts.service';
import { TicketTimelineService } from './ticket-timeline.service';
import { RepairsService } from './repairs.service';
import { TicketEditsService } from './ticket-edits.service';
import { TicketMoveService } from './ticket-move.service';
import { ChecklistEditsService } from './checklist-edits.service';
import { ConfigController } from './config/config.controller';
import { ConfigService } from './config/config.service';
import { LookupsController } from './lookups/lookups.controller';
import { LookupsService } from './lookups/lookups.service';
import { VehiclesController } from './vehicles/vehicles.controller';
import { VehiclesService } from './vehicles/vehicles.service';
import { MechanicRoster } from './mechanic-roster.service';
import { AuthDirectoryClient } from './directory/auth-directory.client';
import { DirectorySync } from './directory/directory-sync.service';
import { DirectoryPollJob } from './directory/directory-poll.job';
import { PeopleCopy } from './directory/people-copy';
import { MechanicWorkService } from './mechanic-work.service';
import { ExpediteDecisionsController } from './expedite-decisions.controller';
import { ExpediteDecisionsService } from './expedite-decisions.service';
import { TransferRequestsController } from './transfers/transfer-requests.controller';
import { TransferRequestsService } from './transfers/transfer-requests.service';
import { HoldListsController, HoldsController } from './holds/holds.controller';
import { HoldListsService } from './holds/hold-lists.service';
import { HoldPartsService } from './holds/hold-parts.service';
import { HoldsService } from './holds/holds.service';
import { AttachmentsModule } from '../attachments/attachments.module';
import { OutsourcingController } from './outsourcing/outsourcing.controller';
import { OutsourcingService } from './outsourcing/outsourcing.service';
import { OutsideShopsController } from './outsourcing/outside-shops.controller';
import { OutsideShopsDirectoryService } from './outsourcing/outside-shops-directory.service';
import { ReferralDecisionsController } from './referral-decisions.controller';
import { ReferralDecisionsService } from './referral-decisions.service';
import { TimeLogController } from './time-log/time-log.controller';
import { TimeLogService } from './time-log/time-log.service';
import { TimeLogStopJob } from './time-log/time-log-stop.job';
import { TimeCorrectionsService } from './time-log/time-corrections.service';
import { AuditLogController } from './audit-log/audit-log.controller';
import { AuditLogService } from './audit-log/audit-log.service';
import { AuditLogExportService } from './audit-log/audit-log-export.service';
import { ReportThrottlerGuard } from '../reports/reports.guard';

@Module({
  // IntegrationsModule: the VMMS fleet client for ticket create's fresh read (spec 0029, AC-5)
  // AttachmentsModule: the job order PDF of an outside shop job (spec 0038)
  imports: [
    SharedModule,
    AiModule,
    IntegrationsModule,
    AttachmentsModule,
    KnowledgeModule,
  ],
  controllers: [
    NavCountsController,
    // Spec 0048: registered before RepairsController so /vrms/repairs/new/* matches before :id
    NewTicketController,
    LastDriverController,
    RepairsController,
    ConfigController,
    LookupsController,
    VehiclesController,
    ReferralDecisionsController,
    ExpediteDecisionsController,
    TransferRequestsController,
    HoldsController,
    HoldListsController,
    OutsourcingController,
    OutsideShopsController,
    TimeLogController,
    AuditLogController,
  ],
  providers: [
    IssueReviewsService,
    FixNoteService,
    NavCountsService,
    NewTicketService,
    LastDriverService,
    RepairsService,
    TicketTimelineService,
    TicketEditsService,
    TicketMoveService,
    ChecklistEditsService,
    ConfigService,
    LookupsService,
    VehiclesService,
    MechanicRoster,
    AuthDirectoryClient,
    DirectorySync,
    DirectoryPollJob,
    PeopleCopy,
    MechanicWorkService,
    ReferralDecisionsService,
    ExpediteDecisionsService,
    TransferRequestsService,
    HoldsService,
    HoldListsService,
    HoldPartsService,
    OutsourcingService,
    OutsideShopsDirectoryService,
    TicketViewsService,
    TicketRowFactsService,
    TicketViewsRetentionJob,
    TimeLogService,
    TimeLogStopJob,
    TimeCorrectionsService,
    AuditLogService,
    AuditLogExportService,
    // The throttler's options and storage are global (registered by the attachments module)
    ReportThrottlerGuard,
  ],
})
export class VrmsModule {}
