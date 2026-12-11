import { ConflictException } from '@nestjs/common';
import { RepairStatus } from '@prisma/client';
import { applyStatusMove, MovingTicket } from './apply-status-move';
import { Actor, createdEvent } from './audit-events';
import { photoRows } from './photo-rules.fake';
import type { PhotoSwitches } from './photo-rules';
import {
  findMove,
  overrideMove,
  type OverrideTarget,
} from './ticket-transitions';
import { takeQueued } from '../notifications/notify-queue';
import { queueVmmsRepairEvent } from '../integrations/vmms-repair-events';

// Spec 0029 (child 0003): the BMS writers and the banner read, tested in their own specs
jest.mock('../integrations/bms/bms-repair-updates', () => ({
  ...jest.requireActual<object>('../integrations/bms/bms-repair-updates'),
  queueBmsRepairUpdate: jest.fn(() => Promise.resolve({ deliveryId: 'b-1' })),
}));
jest.mock('../integrations/bms/expedite-answers', () => ({
  ...jest.requireActual<object>('../integrations/bms/expedite-answers'),
  declineWaitingExpedites: jest.fn(() => Promise.resolve(0)),
}));
jest.mock('./expedite-views', () => ({
  ...jest.requireActual<object>('./expedite-views'),
  waitingExpedites: jest.fn(() => Promise.resolve([])),
}));

// Spec 0029, AC-13: the event's own reads and outbox insert are tested in vmms-repair-events.spec
jest.mock('../integrations/vmms-repair-events', () => ({
  queueVmmsRepairEvent: jest.fn(() => Promise.resolve({ deliveryId: 'd-1' })),
}));
const queued = jest.mocked(queueVmmsRepairEvent);
import { queueBmsRepairUpdate } from '../integrations/bms/bms-repair-updates';
import { declineWaitingExpedites } from '../integrations/bms/expedite-answers';
import { fakeTimeEntries } from './time-log/time-entries.fake';

const ALL_ON: PhotoSwitches = {
  requireBeforeToStart: true,
  requireAfterToSend: true,
  requireAfterToClose: true,
};

// Spec 0014: every effect of one status move, inside the caller's transaction.

const NOW = new Date('2026-10-31T10:00:00.000Z');
const LOADED = new Date('2026-10-31T09:00:00.000Z');

const actor: Actor = {
  sub: 'chief-1',
  email: 'chief@welinc.com',
  name: 'Ramon Villanueva',
  roles: [{ role: 'CHIEF_MECHANIC', system: 'VRMS' }],
  system: 'VRMS',
};

function ticket(status: RepairStatus): MovingTicket {
  return {
    id: 'ticket-1',
    repairStatus: status,
    updatedAt: LOADED,
    vehicleId: 'vehicle-1',
  };
}

function makeTx(
  updateCount = 1,
  vehicleOdometer = 150000,
  photos = photoRows(),
) {
  const calls: string[] = [];
  const tx = {
    timeEntry: fakeTimeEntries(),
    // Spec 0049, AC-4: no open hold unless a test says so
    ticketHold: {
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({}),
    },
    knowledgeOffer: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
    knowledgeEntry: { findMany: jest.fn().mockResolvedValue([]) },
    // Spec 0042, AC-23: the close fills the fix note checks in one write
    $executeRaw: jest.fn().mockResolvedValue(0),
    repairTicket: {
      updateMany: jest.fn(() => {
        calls.push('ticket');
        return Promise.resolve({ count: updateCount });
      }),
    },
    // Spec 0038, AC-7: a cancel or an override out of a shop status ends the open shop job
    outsourcedJob: {
      updateMany: jest.fn(() => {
        calls.push('job.end');
        return Promise.resolve({ count: 0 });
      }),
    },
    repairIssue: {
      // Spec 0035 child 0002: no review marks unless a test says so
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn(() => {
        calls.push('issue.update');
        return Promise.resolve();
      }),
      updateMany: jest.fn(() => {
        calls.push('issue.updateMany');
        return Promise.resolve();
      }),
    },
    // Spec 0034, AC-8: no waiting transfer request to close
    transferRequest: { findFirst: jest.fn().mockResolvedValue(null) },
    auditLog: {
      create: jest.fn(() => {
        calls.push('audit');
        return Promise.resolve();
      }),
    },
    // Spec 0018, AC-7: the live photo counts the photo rule reads
    attachment: {
      groupBy: jest.fn(() => {
        calls.push('photos');
        return Promise.resolve(photos);
      }),
    },
    vehicle: {
      findUniqueOrThrow: jest.fn(() => {
        calls.push('vehicle.read');
        return Promise.resolve({
          odometer: vehicleOdometer,
          status: 'UNDER_REPAIR',
        });
      }),
      update: jest.fn(() => {
        calls.push('vehicle.update');
        return Promise.resolve();
      }),
    },
    // Spec 0020, AC-7: the release's status history row
    vehicleChange: {
      create: jest.fn(() => {
        calls.push('vehicle.change');
        return Promise.resolve();
      }),
    },
  };
  return { tx: tx as never, raw: tx, calls };
}

function move(from: RepairStatus, to: RepairStatus) {
  const m = findMove(from, to);
  if (!m) throw new Error(`no move ${from} to ${to}`);
  return m;
}

describe('applyStatusMove', () => {
  it('refuses a move that does not start from the ticket status (AC-1)', async () => {
    const { tx, raw } = makeTx();
    await expect(
      applyStatusMove(
        tx,
        ticket(RepairStatus.ASSIGNED),
        move(RepairStatus.FOR_VERIFICATION, RepairStatus.CLOSED),
        actor,
        null,
        NOW,
      ),
    ).rejects.toThrow('does not start from ASSIGNED');
    expect(raw.repairTicket.updateMany).not.toHaveBeenCalled();
  });

  it('updates only the loaded updatedAt and writes nothing more on a lost race (AC-12)', async () => {
    const { tx, raw, calls } = makeTx(0);
    await expect(
      applyStatusMove(
        tx,
        ticket(RepairStatus.FOR_VERIFICATION),
        move(RepairStatus.FOR_VERIFICATION, RepairStatus.CLOSED),
        actor,
        null,
        NOW,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(raw.repairTicket.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'ticket-1', updatedAt: LOADED },
      }),
    );
    expect(calls).toEqual(['ticket']);
  });

  it('records when work started on the move into In progress or Outsourced, only once (spec 0018)', async () => {
    for (const [from, to] of [
      [RepairStatus.ASSIGNED, RepairStatus.IN_PROGRESS],
      [RepairStatus.ASSIGNED, RepairStatus.OUTSOURCED],
    ] as const) {
      const { tx, raw } = makeTx();
      // Spec 0029, AC-36: M9 carries the outside shop
      const data = { vmmsProviderId: 'shop-1', outsideShopName: 'Shop' };
      await applyStatusMove(
        tx,
        ticket(from),
        move(from, to),
        actor,
        null,
        NOW,
        {
          data,
        },
      );
      expect(raw.repairTicket.updateMany).toHaveBeenNthCalledWith(2, {
        where: { id: 'ticket-1', workStartedAt: null },
        data: { workStartedAt: NOW, updatedAt: NOW },
      });
    }
  });

  // Spec 0027: the send back column behind "Sent back to me"
  it('sets sentBackAt on Return to mechanic and clears it on a send for verification, close or cancel', async () => {
    const dataOf = async (from: RepairStatus, to: RepairStatus) => {
      const { tx, raw } = makeTx();
      await applyStatusMove(
        tx,
        ticket(from),
        move(from, to),
        actor,
        'note',
        NOW,
      );
      return (
        raw.repairTicket.updateMany.mock.calls[0] as unknown as [
          { data: Record<string, unknown> },
        ]
      )[0].data;
    };

    expect(
      await dataOf(RepairStatus.FOR_VERIFICATION, RepairStatus.IN_PROGRESS),
    ).toMatchObject({ sentBackAt: NOW });
    expect(
      await dataOf(RepairStatus.IN_PROGRESS, RepairStatus.FOR_VERIFICATION),
    ).toMatchObject({ sentBackAt: null });
    expect(
      await dataOf(RepairStatus.FOR_VERIFICATION, RepairStatus.CLOSED),
    ).toMatchObject({ sentBackAt: null });
    expect(
      await dataOf(RepairStatus.IN_PROGRESS, RepairStatus.CANCELLED),
    ).toMatchObject({ sentBackAt: null });
    expect(
      await dataOf(RepairStatus.IN_PROGRESS, RepairStatus.ON_HOLD),
    ).not.toHaveProperty('sentBackAt');
    expect(
      await dataOf(RepairStatus.ASSIGNED, RepairStatus.IN_PROGRESS),
    ).not.toHaveProperty('sentBackAt');
  });

  it('leaves work started alone on every other move (spec 0018)', async () => {
    const { tx, raw } = makeTx();
    await applyStatusMove(
      tx,
      ticket(RepairStatus.IN_PROGRESS),
      move(RepairStatus.IN_PROGRESS, RepairStatus.FOR_VERIFICATION),
      actor,
      null,
      NOW,
    );
    expect(raw.repairTicket.updateMany).toHaveBeenCalledTimes(1);
  });

  describe('photo rules under the row lock (spec 0018, AC-7)', () => {
    const SEND = () =>
      move(RepairStatus.IN_PROGRESS, RepairStatus.FOR_VERIFICATION);

    it('counts photos only after the conditional update took the lock, and writes nothing more when unmet', async () => {
      // The race: the last After photo was removed before this move took the lock, so the count
      // under the lock is zero and the move rolls back
      const { tx, raw, calls } = makeTx(1, 150000, photoRows(1, 0));
      await expect(
        applyStatusMove(
          tx,
          ticket(RepairStatus.IN_PROGRESS),
          SEND(),
          actor,
          null,
          NOW,
          { photoRules: ALL_ON },
        ),
      ).rejects.toMatchObject({
        response: { statusCode: 400, code: 'AFTER_PHOTO_REQUIRED' },
      });
      expect(calls).toEqual(['ticket', 'photos']);
      expect(raw.auditLog.create).not.toHaveBeenCalled();
    });

    it('goes through when the photo is still live at the lock', async () => {
      const { tx, calls } = makeTx(1, 150000, photoRows(1, 1));
      await applyStatusMove(
        tx,
        ticket(RepairStatus.IN_PROGRESS),
        SEND(),
        actor,
        null,
        NOW,
        { photoRules: ALL_ON },
      );
      expect(calls.slice(0, 2)).toEqual(['ticket', 'photos']);
      expect(calls).toContain('audit');
    });

    it('does not count photos for a move with no photo need, even with every switch on', async () => {
      const { tx, calls } = makeTx();
      await applyStatusMove(
        tx,
        ticket(RepairStatus.FOR_VERIFICATION),
        move(RepairStatus.FOR_VERIFICATION, RepairStatus.IN_PROGRESS),
        actor,
        'Redo the brakes',
        NOW,
        { photoRules: ALL_ON },
      );
      expect(calls).not.toContain('photos');
    });

    it('runs no photo rule on the mechanic release and keeps work started (Release)', async () => {
      // The release passes no photoRules: no Before photo, yet it goes through
      const { tx, raw, calls } = makeTx(1, 150000, photoRows(0, 0));
      await applyStatusMove(
        tx,
        ticket(RepairStatus.ASSIGNED),
        move(RepairStatus.ASSIGNED, RepairStatus.OPEN),
        actor,
        null,
        NOW,
      );
      expect(calls).not.toContain('photos');
      // One write only, and it never touches workStartedAt, so it is never cleared
      expect(raw.repairTicket.updateMany).toHaveBeenCalledTimes(1);
      const [{ data }] = raw.repairTicket.updateMany.mock
        .calls[0] as unknown as [{ data: Record<string, unknown> }];
      expect(data).not.toHaveProperty('workStartedAt');
    });
  });

  it('writes in the order ticket, issues, audit, and never the truck (AC-12; spec 0029, AC-4)', async () => {
    const { tx, calls } = makeTx();
    await applyStatusMove(
      tx,
      ticket(RepairStatus.FOR_VERIFICATION),
      move(RepairStatus.FOR_VERIFICATION, RepairStatus.CLOSED),
      actor,
      null,
      NOW,
      { issues: [{ id: 'issue-1', data: { resolutionNote: 'fixed' } }] },
    );
    // Spec 0035 child 0002, AC-46: the close marks unmarked issues Good before the issue writes
    expect(calls).toEqual([
      'ticket',
      'issue.updateMany',
      'issue.update',
      'audit',
    ]);
  });

  it('refuses Verify and close with ISSUES_NOT_FIXED and the ids (child 0002, AC-46)', async () => {
    const { tx, raw } = makeTx();
    raw.repairIssue.findMany.mockResolvedValueOnce([{ id: 'issue-2' }]);
    const error = await applyStatusMove(
      tx,
      ticket(RepairStatus.FOR_VERIFICATION),
      move(RepairStatus.FOR_VERIFICATION, RepairStatus.CLOSED),
      actor,
      null,
      NOW,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toMatchObject({
      code: 'ISSUES_NOT_FIXED',
      issueIds: ['issue-2'],
    });
    expect(raw.auditLog.create).not.toHaveBeenCalled();
  });

  it('marks every unmarked issue Good by the closer on Verify and close (child 0002, AC-46)', async () => {
    const { tx, raw } = makeTx();
    await applyStatusMove(
      tx,
      ticket(RepairStatus.FOR_VERIFICATION),
      move(RepairStatus.FOR_VERIFICATION, RepairStatus.CLOSED),
      actor,
      null,
      NOW,
    );
    expect(raw.repairIssue.updateMany).toHaveBeenCalledWith({
      where: { repairTicketId: 'ticket-1', reviewMark: null },
      data: {
        reviewMark: 'GOOD',
        reviewNote: null,
        reviewedByUserId: 'chief-1',
        reviewedByName: 'Ramon Villanueva',
        reviewedAt: NOW,
      },
    });
  });

  it('clears Not fixed and changed Good marks on Send for verification again (child 0002, AC-45)', async () => {
    const { tx, raw } = makeTx();
    const facts = (id: string, mark: string, note: string) => ({
      id,
      reviewMark: mark,
      resolutionNote: note,
      hoursSpent: null,
      followedKnownFix: null,
    });
    raw.repairIssue.findMany
      .mockResolvedValueOnce([
        facts('same', 'GOOD', 'Bled the brakes'),
        facts('changed', 'GOOD', 'Bled the brakes'),
        facts('redo', 'NOT_FIXED', 'Bled the brakes'),
      ])
      .mockResolvedValueOnce([
        facts('same', 'GOOD', 'Bled the brakes'),
        facts('changed', 'GOOD', 'Replaced the pads'),
        facts('redo', 'NOT_FIXED', 'Bled the brakes'),
      ]);
    await applyStatusMove(
      tx,
      ticket(RepairStatus.IN_PROGRESS),
      move(RepairStatus.IN_PROGRESS, RepairStatus.FOR_VERIFICATION),
      actor,
      null,
      NOW,
      {
        issues: [
          { id: 'changed', data: { resolutionNote: 'Replaced the pads' } },
        ],
      },
    );
    expect(raw.repairIssue.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['changed', 'redo'] }, reviewMark: { not: null } },
      data: expect.objectContaining({ reviewMark: null }) as object,
    });
  });

  it('records the caller as verifier and closes the ticket on Verify (AC-7)', async () => {
    const { tx, raw } = makeTx();
    await applyStatusMove(
      tx,
      ticket(RepairStatus.FOR_VERIFICATION),
      move(RepairStatus.FOR_VERIFICATION, RepairStatus.CLOSED),
      actor,
      null,
      NOW,
    );
    expect(raw.repairTicket.updateMany).toHaveBeenCalledWith({
      where: { id: 'ticket-1', updatedAt: LOADED },
      data: expect.objectContaining({
        repairStatus: RepairStatus.CLOSED,
        updatedAt: NOW,
        lastActivityAt: NOW,
        isUnlocked: false,
        closedAt: NOW,
        verifiedByUserId: 'chief-1',
        verifiedByName: 'Ramon Villanueva',
        verifiedAt: NOW,
      }) as Record<string, unknown>,
    });
  });

  it('leaves the truck to VMMS on close: no status, odometer or history write (spec 0029, AC-4)', async () => {
    const { tx, raw } = makeTx(1, 150000);
    await applyStatusMove(
      tx,
      ticket(RepairStatus.FOR_VERIFICATION),
      move(RepairStatus.FOR_VERIFICATION, RepairStatus.CLOSED),
      actor,
      null,
      NOW,
    );
    expect(raw.vehicle.update).not.toHaveBeenCalled();
    expect(raw.vehicle.findUniqueOrThrow).not.toHaveBeenCalled();
    expect(raw.vehicleChange.create).not.toHaveBeenCalled();
  });

  it('cancels with closedAt, no verifier, and the truck untouched (AC-10)', async () => {
    const { tx, raw } = makeTx(1, 150000);
    await applyStatusMove(
      tx,
      ticket(RepairStatus.IN_PROGRESS),
      move(RepairStatus.IN_PROGRESS, RepairStatus.CANCELLED),
      actor,
      null,
      NOW,
      { data: { cancellationReason: 'Duplicate' } },
    );
    const data = (
      raw.repairTicket.updateMany.mock.calls[0] as unknown[]
    )[0] as {
      data: Record<string, unknown>;
    };
    expect(data.data).toMatchObject({
      repairStatus: RepairStatus.CANCELLED,
      closedAt: NOW,
      cancellationReason: 'Duplicate',
    });
    expect(data.data).not.toHaveProperty('verifiedByUserId');
    expect(raw.vehicle.update).not.toHaveBeenCalled();
  });

  it('clears resolvedAt on every issue of a ticket sent back, keeping notes (AC-9)', async () => {
    const { tx, raw } = makeTx();
    await applyStatusMove(
      tx,
      ticket(RepairStatus.FOR_VERIFICATION),
      move(RepairStatus.FOR_VERIFICATION, RepairStatus.IN_PROGRESS),
      actor,
      'Rear pads still squeal',
      NOW,
    );
    expect(raw.repairIssue.updateMany).toHaveBeenCalledWith({
      where: { repairTicketId: 'ticket-1' },
      data: { resolvedAt: null },
    });
  });

  it('keeps the vehicle under repair on a move into an open status (AC-8)', async () => {
    const { tx, raw } = makeTx();
    await applyStatusMove(
      tx,
      ticket(RepairStatus.ASSIGNED),
      move(RepairStatus.ASSIGNED, RepairStatus.IN_PROGRESS),
      actor,
      null,
      NOW,
    );
    // Only a move into a finished status releases the truck
    expect(raw.vehicle.update).not.toHaveBeenCalled();
    expect(raw.vehicle.findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it('writes a STATUS_CHANGE audit row carrying the trimmed note (AC-8)', async () => {
    const { tx, raw } = makeTx();
    await applyStatusMove(
      tx,
      ticket(RepairStatus.FOR_VERIFICATION),
      move(RepairStatus.FOR_VERIFICATION, RepairStatus.IN_PROGRESS),
      actor,
      '  Rear pads still squeal  ',
      NOW,
    );
    expect(raw.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        repairTicketId: 'ticket-1',
        action: 'STATUS_CHANGE',
        note: 'Rear pads still squeal',
        changes: [
          {
            field: 'repairStatus',
            before: 'FOR_VERIFICATION',
            after: 'IN_PROGRESS',
          },
        ],
        actorUserId: 'chief-1',
        createdAt: NOW,
      }) as Record<string, unknown>,
    });
  });

  it('writes the caller supplied audit row instead of STATUS_CHANGE (AC-1)', async () => {
    const { tx, raw } = makeTx();
    await applyStatusMove(
      tx,
      ticket(RepairStatus.ASSIGNED),
      move(RepairStatus.ASSIGNED, RepairStatus.OPEN),
      actor,
      null,
      NOW,
      { audit: createdEvent() },
    );
    expect(raw.auditLog.create).toHaveBeenCalledTimes(1);
    expect(raw.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: 'CREATED' }) as Record<
        string,
        unknown
      >,
    });
  });

  // Spec 0029, AC-13 and AC-36
  describe('the BMS repair update and the auto decline (spec 0029, child 0003)', () => {
    const bmsQueued = jest.mocked(queueBmsRepairUpdate);
    const declined = jest.mocked(declineWaitingExpedites);
    beforeEach(() => {
      bmsQueued.mockClear();
      declined.mockClear();
    });

    it.each([
      [
        RepairStatus.ASSIGNED,
        RepairStatus.IN_PROGRESS,
        'Status changed to In progress',
        null,
      ],
      [
        RepairStatus.IN_PROGRESS,
        RepairStatus.ON_HOLD,
        'Status changed to On hold',
        null,
      ],
      [
        RepairStatus.FOR_VERIFICATION,
        RepairStatus.CLOSED,
        'Repair finished',
        'CLOSED',
      ],
      [
        RepairStatus.IN_PROGRESS,
        RepairStatus.CANCELLED,
        'Repair cancelled',
        'CANCELLED',
      ],
    ])(
      'tells BMS of %s to %s (AC-17), and declines waiting requests only when it finishes (AC-19)',
      async (from, to, reason, finished) => {
        const { tx } = makeTx(1, 150000, photoRows(5, 5));
        await applyStatusMove(
          tx,
          ticket(from),
          move(from, to),
          actor,
          'note',
          NOW,
        );
        expect(bmsQueued).toHaveBeenCalledWith(tx, 'ticket-1', reason);
        if (finished) {
          expect(declined).toHaveBeenCalledWith(tx, 'ticket-1', finished, NOW);
          // The update is queued before the answers, so BMS reads them in that order
          expect(bmsQueued.mock.invocationCallOrder[0]).toBeLessThan(
            declined.mock.invocationCallOrder[0],
          );
        } else {
          expect(declined).not.toHaveBeenCalled();
        }
      },
    );
  });

  // Spec 0049, AC-25: one BMS update per hold action, with the hold's own text
  it('sends BMS the bmsReason a hold move passes, once', async () => {
    const bmsQueued = jest.mocked(queueBmsRepairUpdate);
    bmsQueued.mockClear();
    const { tx } = makeTx();
    await applyStatusMove(
      tx,
      ticket(RepairStatus.IN_PROGRESS),
      move(RepairStatus.IN_PROGRESS, RepairStatus.ON_HOLD),
      actor,
      null,
      NOW,
      { bmsReason: 'On hold, waiting for parts' },
    );
    expect(bmsQueued).toHaveBeenCalledTimes(1);
    expect(bmsQueued).toHaveBeenCalledWith(
      tx,
      'ticket-1',
      'On hold, waiting for parts',
    );
  });

  // Spec 0049, AC-4a: On hold is transferable, so M7 leaves a waiting transfer request alone
  it('keeps a waiting transfer request through M7', async () => {
    const { tx, raw } = makeTx();
    raw.transferRequest.findFirst.mockResolvedValue({ id: 'tr-1' });
    await applyStatusMove(
      tx,
      ticket(RepairStatus.IN_PROGRESS),
      move(RepairStatus.IN_PROGRESS, RepairStatus.ON_HOLD),
      actor,
      null,
      NOW,
    );
    expect(raw.transferRequest.findFirst).not.toHaveBeenCalled();
  });

  describe('the VMMS repair event', () => {
    beforeEach(() => queued.mockClear());

    it.each([
      [RepairStatus.ASSIGNED, RepairStatus.IN_PROGRESS, 'STATUS_UPDATED'],
      [RepairStatus.FOR_VERIFICATION, RepairStatus.CLOSED, 'COMPLETED'],
      [RepairStatus.IN_PROGRESS, RepairStatus.CANCELLED, 'CANCELLED'],
      [RepairStatus.ASSIGNED, RepairStatus.OPEN, 'STATUS_UPDATED'],
    ])(
      'queues one event for %s to %s as %s, after the audit row',
      async (from, to, type) => {
        const { tx, calls } = makeTx(1, 150000, photoRows(5, 5));
        queued.mockImplementationOnce(() => {
          calls.push('vmms.event');
          return Promise.resolve({ deliveryId: 'd-1' });
        });
        await applyStatusMove(
          tx,
          ticket(from),
          move(from, to),
          actor,
          'note',
          NOW,
        );
        expect(queued).toHaveBeenCalledTimes(1);
        expect(queued).toHaveBeenCalledWith(tx, 'ticket-1', type);
        expect(calls.indexOf('vmms.event')).toBeGreaterThan(
          calls.indexOf('audit'),
        );
      },
    );

    it('queues nothing when the move is stale', async () => {
      const { tx } = makeTx(0);
      await expect(
        applyStatusMove(
          tx,
          ticket(RepairStatus.ASSIGNED),
          move(RepairStatus.ASSIGNED, RepairStatus.IN_PROGRESS),
          actor,
          null,
          NOW,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(queued).not.toHaveBeenCalled();
    });

    it('refuses M9 without the outside shop, and allows it with one', async () => {
      const m9 = move(RepairStatus.IN_PROGRESS, RepairStatus.OUTSOURCED);
      const { tx } = makeTx();
      await expect(
        applyStatusMove(
          tx,
          ticket(RepairStatus.IN_PROGRESS),
          m9,
          actor,
          null,
          NOW,
        ),
      ).rejects.toThrow('outside shop');
      await applyStatusMove(
        tx,
        ticket(RepairStatus.IN_PROGRESS),
        m9,
        actor,
        null,
        NOW,
        { data: { vmmsProviderId: 'shop-1', outsideShopName: 'Shop' } },
      );
      expect(queued).toHaveBeenCalledWith(tx, 'ticket-1', 'STATUS_UPDATED');
    });
  });
});

// Spec 0033: the Admin status override through the same function
describe('applyStatusMove with the override option', () => {
  const admin: Actor = {
    sub: 'admin-1',
    email: 'admin@welinc.com',
    name: 'Ana Reyes',
    roles: [{ role: 'ADMIN', system: 'VRMS' }],
    system: 'VRMS',
  };
  const REASON = 'Closed by mistake, the brake job is not done';

  function overrideTx(mechanics: number, updateCount = 1) {
    const made = makeTx(updateCount);
    const raw = made.raw as typeof made.raw & {
      ticketAssignment: { count: jest.Mock };
    };
    raw.ticketAssignment = {
      count: jest.fn(() => {
        made.calls.push('mechanics');
        return Promise.resolve(mechanics);
      }),
    };
    return { ...made, raw };
  }

  function written(raw: ReturnType<typeof overrideTx>['raw']) {
    const [args] = raw.repairTicket.updateMany.mock.calls[0] as unknown as [
      { data: Record<string, unknown> },
    ];
    return args.data;
  }

  async function run(
    from: RepairStatus,
    to: OverrideTarget,
    mechanics = 1,
    options: { photoRules?: PhotoSwitches } = {},
  ) {
    const made = overrideTx(mechanics);
    await applyStatusMove(
      made.tx,
      ticket(from),
      overrideMove(from, to),
      admin,
      REASON,
      NOW,
      { override: { reason: REASON }, ...options },
    );
    return { ...made, queued: takeQueued(made.tx) };
  }

  it('reopens a closed ticket: clears the close and the verifier, keeps no send back (AC-3, AC-5, AC-8)', async () => {
    const { raw } = await run(RepairStatus.CLOSED, RepairStatus.IN_PROGRESS);
    expect(written(raw)).toMatchObject({
      repairStatus: RepairStatus.IN_PROGRESS,
      statusChangedAt: NOW,
      isUnlocked: false,
      closedAt: null,
      verifiedByUserId: null,
      verifiedByName: null,
      verifiedAt: null,
      sentBackAt: null,
    });
    // resolvedAt cleared on the way back to work; workStartedAt only set when empty
    expect(raw.repairIssue.updateMany).toHaveBeenCalledWith({
      where: { repairTicketId: 'ticket-1' },
      data: { resolvedAt: null },
    });
    expect(queued).toHaveBeenCalledWith(
      expect.anything(),
      'ticket-1',
      'STATUS_UPDATED',
    );
  });

  it('writes one STATUS_OVERRIDE row with the reason and no STATUS_CHANGE (AC-4)', async () => {
    const { raw } = await run(RepairStatus.CANCELLED, RepairStatus.OPEN, 0);
    expect(raw.auditLog.create).toHaveBeenCalledTimes(1);
    const [args] = raw.auditLog.create.mock.calls[0] as unknown as [
      { data: Record<string, unknown> },
    ];
    expect(args.data).toMatchObject({
      repairTicketId: 'ticket-1',
      action: 'STATUS_OVERRIDE',
      changes: [{ field: 'repairStatus', before: 'CANCELLED', after: 'OPEN' }],
      note: REASON,
      createdAt: NOW,
    });
    expect(written(raw)).toMatchObject({
      closedAt: null,
      cancellationReason: null,
    });
  });

  it('closes with no verifier and runs no photo rule (AC-3, AC-5)', async () => {
    const { raw, calls } = await run(
      RepairStatus.FOR_VERIFICATION,
      RepairStatus.CLOSED,
      1,
      { photoRules: ALL_ON },
    );
    const data = written(raw);
    expect(data).toMatchObject({
      repairStatus: RepairStatus.CLOSED,
      closedAt: NOW,
    });
    expect(data).not.toHaveProperty('verifiedByUserId');
    expect(calls).not.toContain('photos');
    // Spec 0035 child 0002, AC-46: the override close skips the issue check rule
    // (the offers settle reads the issues' links, selecting only id and knowledgeEntryId)
    expect(
      raw.repairIssue.findMany.mock.calls.filter(
        ([arg]: [{ select?: { knowledgeEntryId?: boolean } }]) =>
          !arg.select?.knowledgeEntryId,
      ),
    ).toHaveLength(0);
    expect(queued).toHaveBeenCalledWith(
      expect.anything(),
      'ticket-1',
      'COMPLETED',
    );
    expect(declineWaitingExpedites).toHaveBeenCalled();
  });

  it('writes a fresh closedAt and the reason as the cancellation reason on Closed to Cancelled (AC-3, AC-5)', async () => {
    const { raw } = await run(RepairStatus.CLOSED, RepairStatus.CANCELLED);
    expect(written(raw)).toMatchObject({
      closedAt: NOW,
      cancellationReason: REASON,
      verifiedByUserId: null,
    });
  });

  it('clears the outside shop when it leaves Outsourced (AC-3)', async () => {
    const { raw } = await run(
      RepairStatus.OUTSOURCED,
      RepairStatus.IN_PROGRESS,
    );
    expect(written(raw)).toMatchObject({
      vmmsProviderId: null,
      outsideShopName: null,
    });
  });

  it('refuses Open with a mechanic and Assigned with none, after the row lock (AC-11)', async () => {
    const open = overrideTx(1);
    await expect(
      applyStatusMove(
        open.tx,
        ticket(RepairStatus.CLOSED),
        overrideMove(RepairStatus.CLOSED, RepairStatus.OPEN),
        admin,
        REASON,
        NOW,
        {
          override: { reason: REASON },
        },
      ),
    ).rejects.toMatchObject({ response: { code: 'HAS_MECHANICS' } });
    expect(open.calls.slice(0, 2)).toEqual(['ticket', 'mechanics']);
    expect(open.raw.auditLog.create).not.toHaveBeenCalled();

    const assigned = overrideTx(0);
    await expect(
      applyStatusMove(
        assigned.tx,
        ticket(RepairStatus.CLOSED),
        overrideMove(RepairStatus.CLOSED, RepairStatus.ASSIGNED),
        admin,
        REASON,
        NOW,
        {
          override: { reason: REASON },
        },
      ),
    ).rejects.toMatchObject({ response: { code: 'NO_MECHANICS' } });
  });

  it('answers the stale 409 when another write moved the ticket first (AC-11)', async () => {
    const made = overrideTx(1, 0);
    await expect(
      applyStatusMove(
        made.tx,
        ticket(RepairStatus.CLOSED),
        overrideMove(RepairStatus.CLOSED, RepairStatus.IN_PROGRESS),
        admin,
        REASON,
        NOW,
        {
          override: { reason: REASON },
        },
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(made.raw.ticketAssignment.count).not.toHaveBeenCalled();
  });

  it('queues the mechanics notice, plus the verifiers one only around verification (AC-7)', async () => {
    const out = await run(
      RepairStatus.FOR_VERIFICATION,
      RepairStatus.IN_PROGRESS,
    );
    expect(out.queued.map((e) => e.type)).toEqual([
      'ticket.status_overridden',
      'ticket.override_verification',
    ]);
    expect(out.queued[0].data).toEqual({
      from: 'For verification',
      to: 'In progress',
      reason: REASON,
    });
    const quiet = await run(RepairStatus.CANCELLED, RepairStatus.IN_PROGRESS);
    expect(quiet.queued.map((e) => e.type)).toEqual([
      'ticket.status_overridden',
    ]);
    // Never a normal move notice (no "verified" on an override close)
    const close = await run(RepairStatus.IN_PROGRESS, RepairStatus.CLOSED);
    expect(close.queued.map((e) => e.type)).toEqual([
      'ticket.status_overridden',
      'ticket.override_verification',
    ]);
  });

  it('refuses the override option on a table move', async () => {
    const made = overrideTx(1);
    await expect(
      applyStatusMove(
        made.tx,
        ticket(RepairStatus.ASSIGNED),
        move(RepairStatus.ASSIGNED, RepairStatus.IN_PROGRESS),
        admin,
        REASON,
        NOW,
        {
          override: { reason: REASON },
        },
      ),
    ).rejects.toThrow('Only the override move');
  });
});

describe('overrideMove', () => {
  it('is cancel, forward or back by the open status order (State transitions)', () => {
    expect(
      overrideMove(RepairStatus.IN_PROGRESS, RepairStatus.CANCELLED).kind,
    ).toBe('cancel');
    expect(
      overrideMove(RepairStatus.IN_PROGRESS, RepairStatus.CLOSED).kind,
    ).toBe('forward');
    expect(
      overrideMove(RepairStatus.OPEN, RepairStatus.FOR_VERIFICATION).kind,
    ).toBe('forward');
    expect(
      overrideMove(RepairStatus.FOR_VERIFICATION, RepairStatus.ASSIGNED).kind,
    ).toBe('back');
    expect(
      overrideMove(RepairStatus.OPEN, RepairStatus.ASSIGNED),
    ).toMatchObject({
      id: 'OV',
      from: [RepairStatus.OPEN],
      trigger: 'override',
    });
  });

  it('never enters the table, so findMove does not see it', () => {
    expect(
      findMove(RepairStatus.CLOSED, RepairStatus.IN_PROGRESS),
    ).toBeUndefined();
  });
});

describe('applyStatusMove and the open shop job (spec 0038, AC-7)', () => {
  it('ends the open job as CANCELLED on a cancel', async () => {
    const { tx, raw } = makeTx();
    await applyStatusMove(
      tx,
      ticket(RepairStatus.OUTSOURCED),
      move(RepairStatus.OUTSOURCED, RepairStatus.CANCELLED),
      actor,
      'Truck sold',
      NOW,
    );
    expect(raw.outsourcedJob.updateMany).toHaveBeenCalledWith({
      where: {
        repairTicketId: 'ticket-1',
        state: { in: ['AT_SHOP', 'AWAITING_APPROVAL'] },
      },
      data: { state: 'CANCELLED', endedAt: NOW, endReason: 'Ticket cancelled' },
    });
  });

  it('leaves jobs alone on any other move', async () => {
    const { tx, raw } = makeTx();
    await applyStatusMove(
      tx,
      ticket(RepairStatus.ASSIGNED),
      move(RepairStatus.ASSIGNED, RepairStatus.IN_PROGRESS),
      actor,
      null,
      NOW,
    );
    expect(raw.outsourcedJob.updateMany).not.toHaveBeenCalled();
  });
});
