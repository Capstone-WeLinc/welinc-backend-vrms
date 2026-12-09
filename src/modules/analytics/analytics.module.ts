import { Module } from '@nestjs/common';
import SharedModule from '../../shared/shared.module';
import { AnalyticsNumbersService } from './analytics-numbers.service';
import { AnalyticsController } from './analytics.controller';
import { AnalyticsService } from './analytics.service';

// Spec 0013 and spec 0043: live analytics over the VRMS tables, no cache and no copy
@Module({
  imports: [SharedModule],
  controllers: [AnalyticsController],
  providers: [AnalyticsService, AnalyticsNumbersService],
})
export class AnalyticsModule {}
