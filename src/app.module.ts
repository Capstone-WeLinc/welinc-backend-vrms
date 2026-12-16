import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { AppController } from './app.controller';
import { IntegrationsModule } from './modules/integrations/integrations.module';
import { AppService } from './app.service';
import SharedModule from './shared/shared.module';
import AuthModule from './auth/auth.module';
import { VrmsModule } from './modules/vrms/vrms.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { KnowledgeModule } from './modules/knowledge/knowledge.module';
import { AiModule } from './modules/ai/ai.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { ReportsModule } from './modules/reports/reports.module';
import { AttachmentsModule } from './modules/attachments/attachments.module';
import { SessionModule } from './session/session.module';
import { HelpModule } from './modules/help/help.module';
import { HealthController } from './health/health.controller';
import { validateEnv } from './config/env';
import { MonitoringModule } from './monitoring/monitoring.module';

@Module({
  imports: [
    // Spec 0010: the whole environment is checked here, before any module reads it
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
    // Spec 0025: Sentry's request scope, the catch all filter and the staging test route
    MonitoringModule,
    ScheduleModule.forRoot(),
    SharedModule,
    AuthModule,
    NotificationsModule,
    VrmsModule,
    DashboardModule,
    KnowledgeModule,
    AiModule,
    AnalyticsModule,
    ReportsModule,
    AttachmentsModule,
    // Spec 0029: VMMS and BMS integration (service routes and the delivery outbox)
    IntegrationsModule,
    SessionModule,
    // Spec 0054: first time help
    HelpModule,
  ],
  controllers: [AppController, HealthController],
  providers: [AppService],
})
export class AppModule {}
