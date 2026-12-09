import { Module } from '@nestjs/common';
import SharedModule from '../../shared/shared.module';
import { AnalyticsNumbersService } from './analytics-numbers.service';
import { AnalyticsController } from './analytics.controller';

// Spec 0043: live analytics over the VRMS tables, no cache and no copy
@Module({
  imports: [SharedModule],
  controllers: [AnalyticsController],
  providers: [AnalyticsNumbersService],
})
export class AnalyticsModule {}
