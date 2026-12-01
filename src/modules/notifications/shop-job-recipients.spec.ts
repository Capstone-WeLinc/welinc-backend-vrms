import { NOTIFICATION_CATALOG } from './notification-catalog';
import { liveJob } from './notifications.service';

// covers: spec 0038, 0002 AC-21 and 0004 AC-44, AC-46: who a shop job's notices reach

const job = (state: string) => ({
  state,
  sentByUserId: 'sender',
  closedByUserId: 'closer',
});

describe('liveJob (the shop job that speaks for the ticket)', () => {
  it('is the open job, and a closed job only while the ticket is closed with it', () => {
    expect(
      liveJob({ repairStatus: 'OUTSOURCED', outsourcedJobs: [job('AT_SHOP')] }),
    ).toMatchObject({ sentByUserId: 'sender' });
    expect(
      liveJob({ repairStatus: 'CLOSED', outsourcedJobs: [job('CLOSED')] }),
    ).toMatchObject({ closedByUserId: 'closer' });
    // Reopened for in house work: the old job's people no longer hear of the ticket
    expect(
      liveJob({ repairStatus: 'OPEN', outsourcedJobs: [job('CLOSED')] }),
    ).toBeNull();
    expect(liveJob({ repairStatus: 'OPEN', outsourcedJobs: [] })).toBeNull();
  });
});

describe('the shop job notices in the catalog', () => {
  it('sends the due alerts to the sender too, with overdue locked for them', () => {
    expect(NOTIFICATION_CATALOG['ticket.due_soon'].recipients).toContainEqual({
      kind: 'outsourceSender',
    });
    expect(NOTIFICATION_CATALOG['ticket.overdue'].recipients).toContainEqual({
      kind: 'outsourceSender',
    });
  });

  it('asks every approver, tells the closer and sender of an approval and the closer of a return', () => {
    expect(
      NOTIFICATION_CATALOG['outsource.approval_needed'].recipients,
    ).toEqual([{ kind: 'permission', key: 'ticket.outsource.approve' }]);
    expect(NOTIFICATION_CATALOG['outsource.approved'].recipients).toEqual([
      { kind: 'outsourceCloser' },
      { kind: 'outsourceSender' },
    ]);
    expect(NOTIFICATION_CATALOG['outsource.returned'].recipients).toEqual([
      { kind: 'outsourceCloser' },
    ]);
  });
});
