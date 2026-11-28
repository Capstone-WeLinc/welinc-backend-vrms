import { Global, Module } from '@nestjs/common';
import SharedModule from '../../shared/shared.module';
import { DueAlertsJob } from './due-alerts.job';
import { NotificationEmailSender } from './email/notification-email.sender';
import { InboxService } from './inbox.service';
import { NotificationBus } from './notification-bus';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { NotificationRetentionJob } from './notification-retention.job';
import { PreferencesService } from './preferences.service';

// Spec 0031. Global so every service that changes a ticket can call notify() in its transaction
// without importing this module (the ticket, integration and directory modules all do).
@Global()
@Module({
  imports: [SharedModule],
  controllers: [NotificationsController],
  providers: [
    NotificationsService,
    InboxService,
    NotificationBus,
    PreferencesService,
    DueAlertsJob,
    NotificationRetentionJob,
    NotificationEmailSender,
  ],
  exports: [NotificationsService, NotificationEmailSender],
})
export class NotificationsModule {}
