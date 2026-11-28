import type { NotifyEvent } from './notifications.service';

// Spec 0031, AC-31: the shared writers (applyStatusMove, setDueAt) can't know the whole action
// they run in, so they queue their events on the transaction instead of notifying. The action's
// one notify() call at the end of its transaction takes them together with its own events, so
// a priority change plus its recomputed date still reach each person as one item.
//
// Keyed on the transaction client itself (Prisma hands the same object to everything inside one
// interactive transaction). A transaction that never calls notify() simply drops its queue:
// the directory sync's releases do that on purpose, because the people they remove have left
// VRMS (AC-3 only reaches active mechanics).

const queued = new WeakMap<object, NotifyEvent[]>();

export function queueNotification(tx: object, event: NotifyEvent): void {
  const list = queued.get(tx);
  if (list) list.push(event);
  else queued.set(tx, [event]);
}

/** Every event queued on this transaction so far, emptying the queue. */
export function takeQueued(tx: object): NotifyEvent[] {
  const list = queued.get(tx) ?? [];
  queued.delete(tx);
  return list;
}
