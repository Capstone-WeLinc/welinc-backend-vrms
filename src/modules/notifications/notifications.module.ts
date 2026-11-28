import { Global, Module } from '@nestjs/common';
import SharedModule from '../../shared/shared.module';
import { DueAlertsJob } from './due-alerts.job';
import { InboxService } from './inbox.service';
import { NotificationBus } from './notification-bus';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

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
    DueAlertsJob,
  ],
  exports: [NotificationsService],
})
export class NotificationsModule {}
