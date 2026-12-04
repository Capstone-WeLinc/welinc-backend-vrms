import { Module } from '@nestjs/common';
import SharedModule from '../../shared/shared.module';
import { ReportExportService } from './report-export.service';
import { ReportLandingService } from './report-landing.service';
import { ReportsController } from './reports.controller';
import { ReportThrottlerGuard } from './reports.guard';
import { ReportsService } from './reports.service';
import { SavedReportsService } from './saved-reports.service';
import { ReportSubscriptionsJob } from './report-subscriptions.job';
import { SubscriptionsService } from './subscriptions.service';

// Spec 0041: the report engine. Definitions live in report-definitions/, one file per report.
@Module({
  imports: [SharedModule],
  controllers: [ReportsController],
  // The throttler's options and storage are global (registered by the attachments module)
  providers: [
    ReportsService,
    ReportExportService,
    ReportLandingService,
    SavedReportsService,
    SubscriptionsService,
    ReportSubscriptionsJob,
    ReportThrottlerGuard,
  ],
})
export class ReportsModule {}
