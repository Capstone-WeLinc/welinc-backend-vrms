import { Module } from '@nestjs/common';
import SharedModule from '../../shared/shared.module';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';

// Spec 0041: the report engine. Definitions live in report-definitions/, one file per report.
@Module({
  imports: [SharedModule],
  controllers: [ReportsController],
  providers: [ReportsService],
})
export class ReportsModule {}
