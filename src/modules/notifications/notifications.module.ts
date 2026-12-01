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
import { PushDevicesService } from './push/push-devices.service';
import { PushReceiptsJob } from './push/push-receipts.job';
import { PushDeviceThrottlerGuard } from './push/push-throttler.guard';
import { PushSender } from './push/push.sender';

// Spec 0031. Global so every service that changes a ticket can call notify() in its transaction
// without importing this module (the ticket, integration and directory modules all do).
@Global()
@Module({
  // Spec 0035: the push device register route's limit uses the throttler the attachments
  // module registers (a global module); the route sets its own 10 a minute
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
    PushSender,
    PushDevicesService,
    PushReceiptsJob,
    PushDeviceThrottlerGuard,
  ],
  exports: [NotificationsService, NotificationEmailSender, PushSender],
})
export class NotificationsModule {}
