import type { PrismaService } from '../shared/prisma.service';
import {
  ACTIVITY_WINDOW_MS,
  PersonActivity,
  isBackgroundRequest,
} from './person-activity';

// covers: spec 0050 AC-27 (conditional last active write, at most once per 10 minutes, never
// fails the request)

const T0 = Date.parse('2026-12-11T00:00:00.000Z');
const flush = () => new Promise((resolve) => setImmediate(resolve));

function setup(updateMany = jest.fn(() => Promise.resolve({ count: 1 }))) {
  const prisma = { vrmsPerson: { updateMany } } as unknown as PrismaService;
  return { activity: new PersonActivity(prisma), updateMany };
}

describe('PersonActivity.touch', () => {
  it('writes only when the stored time is null or older than 10 minutes', () => {
    const { activity, updateMany } = setup();
    activity.touch('u1', T0);
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        authUserId: 'u1',
        OR: [
          { lastActiveAt: null },
          { lastActiveAt: { lt: new Date(T0 - ACTIVITY_WINDOW_MS) } },
        ],
      },
      data: { lastActiveAt: new Date(T0) },
    });
  });

  it('tries at most once per 10 minutes per person in this replica', () => {
    const { activity, updateMany } = setup();
    activity.touch('u1', T0);
    activity.touch('u1', T0 + ACTIVITY_WINDOW_MS - 1);
    activity.touch('u2', T0 + 1);
    expect(updateMany).toHaveBeenCalledTimes(2);
    activity.touch('u1', T0 + ACTIVITY_WINDOW_MS);
    expect(updateMany).toHaveBeenCalledTimes(3);
  });

  it('sweeps people it has not seen for 10 minutes', () => {
    const { activity } = setup();
    activity.touch('u1', T0);
    activity.touch('u2', T0 + 1000);
    expect(activity.remembered).toBe(2);
    activity.touch('u3', T0 + ACTIVITY_WINDOW_MS + 500);
    // u1 is past the window, u2 is not yet
    expect(activity.remembered).toBe(2);
  });

  it('swallows a failing write and a throwing client', async () => {
    const rejecting = setup(
      jest.fn(() => Promise.reject(new Error('db down'))),
    );
    expect(() => rejecting.activity.touch('u1', T0)).not.toThrow();
    await flush();

    const throwing = setup(
      jest.fn(() => {
        throw new Error('bad uuid');
      }),
    );
    expect(() => throwing.activity.touch('u1', T0)).not.toThrow();
  });

  it('does not retry a failed write before the window ends', async () => {
    const { activity, updateMany } = setup(
      jest.fn(() => Promise.reject(new Error('db down'))),
    );
    activity.touch('u1', T0);
    await flush();
    activity.touch('u1', T0 + 60_000);
    expect(updateMany).toHaveBeenCalledTimes(1);
  });
});

describe('isBackgroundRequest', () => {
  it('reads X-VRMS-Background: 1 only', () => {
    expect(isBackgroundRequest({ 'x-vrms-background': '1' })).toBe(true);
    expect(isBackgroundRequest({ 'x-vrms-background': '0' })).toBe(false);
    expect(isBackgroundRequest({})).toBe(false);
  });
});
