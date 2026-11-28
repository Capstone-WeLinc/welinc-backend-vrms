import type {
  NotificationsService,
  NotifyActor,
  NotifyEvent,
} from './notifications.service';

/** A test copy of NotificationsService that records what it was asked and writes nothing. */
export class FakeNotifications {
  readonly calls: { actor: NotifyActor; events: NotifyEvent[] }[] = [];

  notify(_tx: unknown, actor: NotifyActor, events: NotifyEvent[]) {
    if (events.length) this.calls.push({ actor, events });
    return Promise.resolve({});
  }

  asService(): NotificationsService {
    return this as unknown as NotificationsService;
  }
}

export function fakeNotifications(): NotificationsService {
  return new FakeNotifications().asService();
}
