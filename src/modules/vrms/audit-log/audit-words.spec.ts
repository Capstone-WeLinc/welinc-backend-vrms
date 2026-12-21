import {
  AUDIT_ACTIONS,
  personGaragesEvent,
  WORTH_CHECKING,
  type AuditChange,
} from '../audit-events';
import {
  aboutOf,
  ACTION_TITLES,
  changeChoices,
  fieldChoices,
  fieldLines,
  itemText,
  summaryOf,
  titleOf,
  whatChanged,
} from './audit-words';

// covers: spec 0045 AC-3, AC-4, AC-8, AC-12, AC-16, AC-27

const change = (
  field: string,
  before: string | null,
  after: string | null,
): AuditChange => ({ field, before, after });

const status = change('repairStatus', 'IN_PROGRESS', 'CLOSED');
const code = (value: string) => ({ kind: 'code', value });
const text = (value: string) => ({ kind: 'text', value });
const money = (value: string) => ({ kind: 'money', value });
const money1 = change('partsCost', '100.00', '4850.00');

describe('titles', () => {
  it('has a title for every action', () => {
    for (const action of AUDIT_ACTIONS) {
      expect(ACTION_TITLES[action]).toBeTruthy();
    }
  });

  it('reads an unknown action as its code in words', () => {
    expect(titleOf('OLD_THING')).toBe('Old thing');
    expect(titleOf('constructor')).not.toBe(Object);
    expect(summaryOf('OLD_THING', []).lead).toBe('Old thing');
  });
});

describe('summaries', () => {
  it.each([
    ['STATUS_CHANGE', 'Status', 'strong'],
    ['STATUS_OVERRIDE', 'Status overridden', 'flag'],
  ])('%s shows the status pair', (action, lead, tone) => {
    expect(summaryOf(action, [status])).toEqual({
      lead,
      tone,
      before: { kind: 'status', value: 'IN_PROGRESS' },
      after: { kind: 'status', value: 'CLOSED' },
      more: 0,
    });
  });

  it('flags an unlock with no values', () => {
    expect(
      summaryOf('UNLOCK', [change('isUnlocked', 'false', 'true')]),
    ).toEqual({
      lead: 'Ticket unlocked',
      tone: 'flag',
      before: null,
      after: null,
      more: 0,
    });
  });

  it('leads a cost update with the first changed field and skips the total in more', () => {
    expect(
      summaryOf('COST_UPDATE', [
        change('totalCost', '100.00', '4900.00'),
        change('laborCost', '0.00', '50.00'),
        money1,
      ]),
    ).toMatchObject({
      lead: 'Parts cost',
      before: money('100.00'),
      after: money('4850.00'),
      more: 1,
    });
  });

  it('shows None for a cleared value and counts the other edited fields', () => {
    expect(
      summaryOf('TICKET_EDITED', [
        change('remarks', 'old', null),
        change('driver', 'A', 'B'),
      ]),
    ).toMatchObject({
      lead: 'Remarks',
      before: text('old'),
      after: text('None'),
      more: 1,
    });
  });

  it('words a moved ticket', () => {
    expect(
      summaryOf('GARAGE_CHANGE', [change('garage', 'Pulilan', 'Marikina')]),
    ).toMatchObject({
      lead: 'Moved',
      before: text('Pulilan'),
      after: text('Marikina'),
    });
  });

  it('names whose home garage changed', () => {
    expect(
      summaryOf('MECHANIC_GARAGE_CHANGED', [
        change('mechanic', 'Carl', 'Carl'),
        change('mechanicGarage', 'Pulilan', 'Marikina'),
      ]).lead,
    ).toBe('Carl’s home garage');
  });

  const garage = (name: string) => ({ id: name.toLowerCase(), name });
  it.each([
    [['Pulilan'], ['Pulilan', 'Marikina'], 'Added Marikina'],
    [['Pulilan', 'Marikina'], ['Marikina'], 'Removed Pulilan'],
    [['Pulilan'], ['Marikina'], 'Added Marikina, removed Pulilan'],
    [['Pulilan'], [], 'Removed Pulilan'],
  ])('words garages %j to %j', (before, after, words) => {
    const event = personGaragesEvent(
      'Carl',
      before.map(garage),
      after.map(garage),
    );
    expect(summaryOf('PERSON_GARAGES_CHANGED', event.changes)).toEqual({
      lead: 'Carl’s garages',
      tone: 'strong',
      before: null,
      after: text(words),
      more: 0,
    });
  });

  it.each<[string, AuditChange[], unknown]>([
    ['TRANSFER_APPROVED', [change('mechanic', 'A', 'B')], text('B')],
    [
      'KNOWLEDGE_LINK',
      [change('knowledgeEntry', null, 'Brakes')],
      text('Brakes'),
    ],
    ['KNOWLEDGE_UPDATED', [change('knowledgeVersion', '1', '2')], text('2')],
    ['TRANSFER_REQUESTED', [change('requester', null, 'A')], text('A')],
    ['TRANSFER_DECLINED', [change('requester', 'A', null)], text('A')],
    ['TRANSFER_CANCELLED', [change('requester', 'A', null)], text('A')],
    [
      'ISSUE_ADDED',
      [change('issue', null, '[Brakes] Pads: worn')],
      text('Pads: worn'),
    ],
    ['ISSUE_REMOVED', [change('issue', '[Brakes] Pads', null)], text('Pads')],
    [
      'ISSUE_REVIEWED',
      [change('reviewMark', null, 'GOOD')],
      text('Looks good'),
    ],
    ['ISSUE_REVIEWED', [change('reviewMark', 'GOOD', null)], text('Cleared')],
    [
      'ATTACHMENT_REMOVED',
      [change('attachment', 'Receipt: a.pdf', null)],
      text('a.pdf'),
    ],
    ['TIME_ADDED', [change('mechanic', null, 'A')], text('A')],
    ['TIME_AUTO_STOPPED', [change('mechanic', null, 'A')], text('A')],
    ['REFERRAL_ADDED', [change('referral', null, 'WO-1')], code('WO-1')],
    [
      'REFERRAL_REJECTED',
      [change('referral', 'WAITING', 'WO-1')],
      code('WO-1'),
    ],
    ['EXPEDITE_REQUESTED', [change('expedite', null, 'JO-1')], code('JO-1')],
    ['JOB_ORDER_CREATED', [change('jobOrder', null, 'JO-2')], code('JO-2')],
    ['OUTSOURCE_SENT', [change('shop', null, 'Best Shop')], text('Best Shop')],
    [
      'DELIVERY_RETRIED',
      [change('delivery', null, 'VMMS REPAIR_EVENT')],
      text('Repair event to VMMMS'),
    ],
    [
      'DELIVERY_DISMISSED',
      [change('delivery', null, 'VMMS REPEAT_REPAIR')],
      text('Recurring issue to VMMMS'),
    ],
    [
      'SAVED_REPORT_DELETED',
      [change('savedReportName', null, 'My costs')],
      text('My costs'),
    ],
  ])('%s shows its value', (action, changes, after) => {
    expect(summaryOf(action, changes).after).toEqual(after);
  });

  it('shows a moved photo as Before and After', () => {
    expect(
      summaryOf('ATTACHMENT_MOVED', [change('kind', 'VEHICLE_PHOTO', 'PROOF')]),
    ).toMatchObject({ before: text('Before'), after: text('After') });
  });

  it('counts the other mechanics', () => {
    expect(
      summaryOf('MECHANIC_ASSIGNED', [
        change('mechanic', null, 'A'),
        change('mechanic', null, 'B'),
      ]),
    ).toMatchObject({ after: text('A'), more: 1 });
  });

  it.each<[string, number | undefined, string, string]>([
    ['STEP_CHECKED', 9, '9 steps ticked', 'quiet'],
    ['STEP_CHECKED', undefined, '1 step ticked', 'quiet'],
    ['STEP_UNCHECKED', 2, '2 steps unticked', 'quiet'],
    ['STEP_ADDED', 2, '2 steps added', 'quiet'],
    ['STEP_EDITED', 2, '2 steps reworded', 'quiet'],
    ['STEP_MOVED', 2, '2 steps moved', 'quiet'],
    ['STEP_REMOVED', 2, '2 steps removed', 'strong'],
  ])('%s run of %s reads %s', (action, count, lead, tone) => {
    expect(summaryOf(action, [], count)).toMatchObject({ lead, tone });
  });

  it('folds photos but never documents', () => {
    expect(
      summaryOf('ATTACHMENT_ADDED', [change('kind', null, 'PROOF')], 3).lead,
    ).toBe('3 photos added');
    expect(
      summaryOf('ATTACHMENT_ADDED', [change('kind', null, 'RECEIPT')]).lead,
    ).toBe('File added');
  });
});

describe('fields', () => {
  it('never shows the hidden names, or the person the row is about', () => {
    const hidden = [
      'issueId',
      'stepId',
      'attachmentId',
      'outsourcedJobId',
      'savedReportId',
      'personGarageIds',
      'query',
      'checked',
    ].map((field) => change(field, 'a', 'b'));
    expect(fieldLines('TICKET_EDITED', hidden)).toEqual([]);
    const event = personGaragesEvent('Carl', [], [{ id: 'x', name: 'M' }]);
    expect(fieldLines(event.action, event.changes)).toEqual([
      { label: 'Garages', before: null, after: text('M') },
    ]);
    expect(aboutOf(event.action, event.changes)).toBe('Carl');
    expect(aboutOf('TICKET_EDITED', event.changes)).toBeNull();
    expect(
      fieldLines('ATTACHMENT_REMOVED', [change('kind', null, 'RECEIPT')]),
    ).toEqual([]);
  });

  it('still reads an unknown field, cut to 200 characters', () => {
    const [line] = fieldLines('TICKET_EDITED', [
      change('referenceNumber', null, 'x'.repeat(300)),
    ]);
    expect(line.label).toBe('Reference number');
    expect(line.after?.value).toHaveLength(200);
  });

  it('hides stored JSON of a saved report', () => {
    expect(
      fieldLines('SAVED_REPORT_UPDATED', [
        change('savedReportName', null, 'New'),
        change('name', 'Old', 'New'),
        change('filters', '{}', '{"a":1}'),
      ]),
    ).toEqual([
      { label: 'Name', before: text('Old'), after: text('New') },
      { label: 'Filters', before: null, after: text('Changed') },
    ]);
  });

  it('words values for the file', () => {
    expect(whatChanged('STATUS_CHANGE', [status])).toBe(
      'Status: In progress to Closed',
    );
    expect(whatChanged('COST_UPDATE', [money1])).toBe(
      'Parts: ₱100.00 to ₱4,850.00',
    );
    expect(
      whatChanged('TICKET_EDITED', [
        change('dueAt', null, '2026-12-08T03:26:28.000Z'),
      ]),
    ).toBe('Due date: 2026-12-08 11:26');
  });

  it.each<[string, AuditChange[], string]>([
    ['STEP_CHECKED', [change('step', null, '3. Torque')], '3. Torque'],
    [
      'STEP_ADDED',
      [change('position', null, '3'), change('text', null, 'Torque')],
      '3. Torque',
    ],
    [
      'STEP_REMOVED',
      [change('position', '3', null), change('text', 'Torque', null)],
      '3. Torque',
    ],
    ['STEP_EDITED', [change('text', 'Old', 'New')], 'Old to New'],
    [
      'STEP_MOVED',
      [change('text', null, 'Torque'), change('position', '5', '2')],
      'Torque, step 5 to step 2',
    ],
    ['ATTACHMENT_ADDED', [change('attachment', null, 'Proof: a.jpg')], 'a.jpg'],
  ])('words a %s run item', (action, changes, words) => {
    expect(itemText(action, changes)).toBe(words);
  });
});

describe('choices', () => {
  it('leaves costs out without the right', () => {
    expect(changeChoices(false).map((c) => c.category)).not.toContain('COSTS');
    expect(changeChoices(true).map((c) => c.category)).toContain('COSTS');
    expect(fieldChoices(false).map((f) => f.key)).not.toContain('cost');
    expect(fieldChoices(true).map((f) => f.key)).toContain('cost');
  });

  it('keeps Worth checking inside the catalog', () => {
    for (const action of WORTH_CHECKING) {
      expect(AUDIT_ACTIONS).toContain(action);
    }
  });
});
