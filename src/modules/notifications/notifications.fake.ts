import type {
  NotificationsService,
  NotifyActor,
  NotifyEvent,
} from './notifications.service';
import { takeQueued } from './notify-queue';

/** A test copy of NotificationsService that records what it was asked and writes nothing. */
export class FakeNotifications {
  readonly calls: { actor: NotifyActor; events: NotifyEvent[] }[] = [];

  /** Like the real one: the events queued on the transaction, then the action's own. */
  notify(tx: object, actor: NotifyActor, own: NotifyEvent[] = []) {
    const events = [...takeQueued(tx), ...own];
    if (events.length) this.calls.push({ actor, events });
    return Promise.resolve({});
  }

  /** Spec 0038: other approvers, as the test sets them. */
  holders = 1;
  holderCount() {
    return Promise.resolve(this.holders);
  }

  asService(): NotificationsService {
    return this as unknown as NotificationsService;
  }
}

export function fakeNotifications(): NotificationsService {
  return new FakeNotifications().asService();
}
