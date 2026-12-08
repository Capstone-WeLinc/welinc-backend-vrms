import type { TimeEntry } from '@prisma/client';
import { secondsBetween } from './time-rules';

// Spec 0039, AC-30 and AC-31: the `timeLog` of a ticket detail, the same for the web and the phone.

export type EntryRow = TimeEntry & {
  mechanic: { name: string; authUserId: string };
};

export const entryInclude = {
  mechanic: { select: { name: true, authUserId: true } },
} as const;

export function presentEntry(e: EntryRow, now: Date) {
  return {
    id: e.id,
    mechanicId: e.mechanicId,
    mechanicName: e.mechanic.name,
    startedAt: e.startedAt.toISOString(),
    endedAt: e.endedAt?.toISOString() ?? null,
    seconds: secondsBetween(e.startedAt, e.endedAt ?? now),
    startSource: e.startSource,
    endSource: e.endSource,
    endReason: e.endReason,
    marks: {
      web: e.startSource === 'WEB' || e.endSource === 'WEB',
      offline: e.offline,
      adjusted: e.adjusted,
      backdated: e.backdated,
      autoStoppedAt:
        e.endReason === 'SHIFT_END' || e.endReason === 'OVERTIME_CAP'
          ? (e.endedAt?.toISOString() ?? null)
          : null,
      corrected: e.correctedAt
        ? { at: e.correctedAt.toISOString(), byName: e.correctedByName }
        : null,
      removed: e.removedAt
        ? {
            at: e.removedAt.toISOString(),
            byName: e.removedByName,
            reason: e.removeReason,
          }
        : null,
    },
  };
}

export type TimeLogInput = {
  entries: EntryRow[];
  /** AC-21: what the send form's hours start from. */
  suggestedHours: { issueId: string; hours: number }[];
  /** The people on the ticket now, listed even with no time. */
  assigned: { mechanicId: string; name: string; authUserId: string }[];
  userId: string | null;
  canClock: boolean;
  canManage: boolean;
  rules: {
    shiftStartMinutes: number;
    shiftEndMinutes: number;
    backdateMaxMinutes: number;
  };
  now: Date;
};

export function buildTimeLog(input: TimeLogInput) {
  const { now, userId } = input;
  const people = new Map<
    string,
    {
      mechanicId: string;
      name: string;
      /** The web knows the viewer's auth user id, not their mechanic id. */
      isMe: boolean;
      seconds: number;
      running: boolean;
      runningSince: string | null;
      lastEndedAt: string | null;
    }
  >();
  const person = (mechanicId: string, name: string, authUserId: string) => {
    let row = people.get(mechanicId);
    if (!row) {
      row = {
        mechanicId,
        name,
        isMe: authUserId === userId,
        seconds: 0,
        running: false,
        runningSince: null,
        lastEndedAt: null,
      };
      people.set(mechanicId, row);
    }
    return row;
  };
  for (const a of input.assigned) person(a.mechanicId, a.name, a.authUserId);

  let allSeconds = 0;
  let mineSeconds = 0;
  let myRunningEntryId: string | null = null;
  const entries = input.entries.map((e) => presentEntry(e, now));
  input.entries.forEach((e, i) => {
    const row = person(e.mechanicId, e.mechanic.name, e.mechanic.authUserId);
    // A removed entry stays listed, out of every total
    if (e.removedAt) return;
    const { seconds, endedAt, startedAt } = entries[i];
    row.seconds += seconds;
    allSeconds += seconds;
    const mine = e.mechanic.authUserId === userId;
    if (mine) mineSeconds += seconds;
    if (endedAt === null) {
      row.running = true;
      row.runningSince = startedAt;
      if (mine) myRunningEntryId = e.id;
    } else if (!row.lastEndedAt || endedAt > row.lastEndedAt) {
      row.lastEndedAt = endedAt;
    }
  });

  return {
    asOf: now.toISOString(),
    entries,
    totals: { allSeconds, perPerson: [...people.values()] },
    mineSeconds,
    myRunningEntryId: myRunningEntryId as string | null,
    suggestedHours: input.suggestedHours,
    can: { clock: input.canClock, manage: input.canManage },
    rules: input.rules,
  };
}
