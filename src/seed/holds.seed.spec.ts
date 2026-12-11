import {
  planHolds,
  reasonOf,
  type HoldEpisode,
} from '../../prisma/seeds/holds.seed';

// Spec 0049, AC-27: the seed deals every hold state out over the story's holds, by rule

const now = new Date('2026-12-11T09:00:00Z');
const hoursAgo = (h: number) => new Date(+now - h * 3_600_000);

function episode(
  id: string,
  startHoursAgo: number,
  extra: Partial<HoldEpisode> = {},
): HoldEpisode {
  return {
    ticketId: id,
    garage: 'Marikina',
    start: {
      at: hoursAgo(startHoursAgo),
      email: 'mech.juan@welinc.com',
      role: 'MECHANIC',
    },
    note: 'Waiting for parts: clutch kit out of stock at the usual supplier, ordered from Manila.',
    end: null,
    dueAt: new Date(+now + 6 * 3_600_000),
    dueAtSource: 'PRIORITY',
    parts: [],
    ...extra,
  };
}

const ended = (
  id: string,
  startHoursAgo: number,
  endHoursAgo: number,
  extra: Partial<HoldEpisode> = {},
) =>
  episode(id, startHoursAgo, {
    end: {
      at: hoursAgo(endHoursAgo),
      email: 'mech.juan@welinc.com',
      to: 'IN_PROGRESS',
      override: false,
    },
    ...extra,
  });

describe('seed holds (spec 0049, AC-27)', () => {
  const episodes = [
    episode('open-new', 4),
    episode('open-old', 30),
    episode('open-late', 50, { dueAt: hoursAgo(10) }),
    episode('open-approval', 60, {
      note: 'Waiting for approval of cost: the tyre set is over the usual budget.',
    }),
    episode('open-chief', 2, {
      start: {
        at: hoursAgo(2),
        email: 'vrms.chief@welinc.com',
        role: 'CHIEF_MECHANIC',
      },
    }),
    ended('ended-1', 100, 20),
    ended('ended-2', 120, 40),
    ended('ended-3', 140, 60, {
      parts: [{ id: 'part-1', name: 'Clutch disc', quantity: 1 }],
    }),
    ended('ended-4', 160, 80),
    ended('ended-shop', 170, 90, {
      end: {
        at: hoursAgo(90),
        email: 'vrms.chief@welinc.com',
        to: 'OUTSOURCED',
        override: false,
      },
    }),
  ];
  const plans = planHolds(episodes, now);
  const of = (id: string) => plans.find((p) => p.episode.ticketId === id)!;

  it('plans one hold per episode', () => {
    expect(plans).toHaveLength(episodes.length);
  });

  it('leaves a mechanic hold under 24 hours and one over waiting for confirmation', () => {
    expect(of('open-new').decision).toBe('PENDING');
    expect(of('open-old').decision).toBe('PENDING');
    expect(of('open-new').decidedAt).toBeNull();
  });

  it('confirms a Chief hold at once, by the Chief', () => {
    expect(of('open-chief')).toMatchObject({
      decision: 'CONFIRMED',
      decidedByEmail: 'vrms.chief@welinc.com',
    });
    expect(of('open-chief').decidedAt).toEqual(hoursAgo(2));
  });

  it('makes a ticket that was already late a parts hold past its date', () => {
    const late = of('open-late');
    expect(late.code).toBe('parts');
    expect(+late.expectedAt).toBeLessThan(+now);
    expect(+late.expectedAt).toBeGreaterThan(+late.episode.start.at);
    // Lateness while held reads the expected date (AC-14); the paused date keeps the work left
    expect(late.workLeft).toBe(40 * 60);
    expect(+late.heldDue!).toBe(+late.expectedAt + late.workLeft * 60_000);
  });

  it('keeps the other open holds on time, the due date paused at expected plus work left', () => {
    const approval = of('open-approval');
    expect(approval.code).toBe('approval');
    expect(approval.decision).toBe('CONFIRMED');
    expect(+approval.expectedAt).toBeGreaterThan(+now);
    expect(+approval.heldDue!).toBe(
      +approval.expectedAt + approval.workLeft * 60_000,
    );
    expect(approval.parts).toEqual([]);
  });

  it('gives a parts hold its parts, named from the note', () => {
    expect(of('open-new').parts).toEqual([
      expect.objectContaining({
        name: 'Clutch kit',
        quantity: 1,
        repairPartId: null,
      }),
    ]);
  });

  it('deals the ended states out: undecided, rejected, parts added and parts waiting', () => {
    const states = plans
      .filter((p) => p.episode.end)
      .map((p) => [p.episode.ticketId, p.decision, p.endCause]);
    expect(states).toEqual([
      ['ended-1', 'PENDING', 'RESUMED'],
      ['ended-2', 'REJECTED', 'REJECTED'],
      ['ended-3', 'CONFIRMED', 'RESUMED'],
      ['ended-4', 'CONFIRMED', 'RESUMED'],
      ['ended-shop', 'CONFIRMED', 'OUTSOURCED'],
    ]);
    expect(of('ended-2').decisionReason).toBeTruthy();
    expect(of('ended-3').parts).toEqual([
      expect.objectContaining({ repairPartId: 'part-1', name: 'Clutch disc' }),
    ]);
    expect(of('ended-3').parts[0].addedAt).not.toBeNull();
    expect(of('ended-4').code).toBe('parts');
    expect(of('ended-4').parts[0]).toMatchObject({
      repairPartId: null,
      addedAt: null,
    });
  });

  it('keeps every expected date after the start and inside 60 days', () => {
    for (const p of plans) {
      expect(+p.expectedAt).toBeGreaterThan(+p.episode.start.at);
      expect(+p.expectedAt - +p.episode.start.at).toBeLessThanOrEqual(
        60 * 86_400_000,
      );
    }
  });

  it('is the same plan on every run', () => {
    expect(planHolds(episodes, now)).toEqual(plans);
  });

  it.each([
    [
      'Waiting for approval of cost: the Admin is checking the quote.',
      'approval',
    ],
    ['Sta. Rosa has the alignment rig.', 'tool'],
    [
      'Waiting for the driver to bring the truck back after the client run.',
      'other',
    ],
    [null, 'parts'],
  ])('reads the reason of "%s" as %s', (note, code) => {
    expect(reasonOf(note)).toBe(code);
  });
});
