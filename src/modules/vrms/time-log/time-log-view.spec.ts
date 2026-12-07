import { buildTimeLog } from './time-log-view';

// covers: spec 0039 AC-31

const person = (mechanicId: string) => ({
  mechanicId,
  name: mechanicId,
  authUserId: `user-${mechanicId}`,
});

describe('buildTimeLog', () => {
  it("marks the viewer's own row, by auth user id", () => {
    const log = buildTimeLog({
      entries: [],
      suggestedHours: [],
      assigned: [person('m1'), person('m2')],
      userId: 'user-m2',
      canClock: true,
      canManage: false,
      rules: {
        shiftStartMinutes: 420,
        shiftEndMinutes: 1020,
        backdateMaxMinutes: 120,
      },
      now: new Date(),
    });
    expect(log.totals.perPerson.map((p) => p.isMe)).toEqual([false, true]);
  });
});
