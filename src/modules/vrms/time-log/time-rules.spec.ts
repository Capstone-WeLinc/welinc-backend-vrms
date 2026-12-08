import {
  capAt,
  fitStart,
  fitToPeriod,
  Held,
  manilaDayStart,
  progressPeriods,
} from './time-rules';

// covers: spec 0039 AC-2, AC-5, AC-11, AC-12, AC-17

/** A Philippine wall clock time on 2026-12-08. */
const at = (time: string, day = '08') =>
  new Date(`2026-12-${day}T${time}:00+08:00`);
const rules = { shiftEndMinutes: 17 * 60, overtimeHours: 3 };

describe('capAt (AC-17)', () => {
  it('caps a day shift clock at the shift end', () => {
    expect(capAt(at('08:00'), rules)).toEqual(at('17:00'));
  });

  it('caps a clock started at or after it at start plus the overtime limit', () => {
    expect(capAt(at('17:00'), rules)).toEqual(at('20:00'));
    expect(capAt(at('23:00'), rules)).toEqual(at('02:00', '09'));
  });

  it('reads the Philippine day, not the UTC one', () => {
    expect(manilaDayStart(at('06:00'))).toEqual(at('00:00'));
    expect(capAt(at('06:00'), rules)).toEqual(at('17:00'));
  });
});

describe('progressPeriods (AC-11)', () => {
  const ticket = {
    repairStatus: 'IN_PROGRESS',
    workStartedAt: at('08:00'),
    closedAt: null,
    statusChangedAt: at('13:00'),
  };
  const move = (before: string, after: string, time: string, tap?: string) => ({
    createdAt: at(time),
    changes: [
      {
        field: 'repairStatus',
        before,
        after,
        ...(tap && { effectiveAt: at(tap).toISOString() }),
      },
    ],
  });

  it('reads each span from the status rows, at the tap time when stored', () => {
    const periods = progressPeriods(
      [
        move('ASSIGNED', 'IN_PROGRESS', '10:40', '09:00'),
        move('IN_PROGRESS', 'FOR_VERIFICATION', '11:00'),
        move('FOR_VERIFICATION', 'IN_PROGRESS', '13:00'),
      ],
      ticket,
    );
    expect(periods).toEqual([
      { from: at('09:00'), to: at('11:00') },
      { from: at('13:00'), to: null },
    ]);
  });

  it('uses workStartedAt when the ticket has no status rows', () => {
    expect(progressPeriods([], ticket)).toEqual([
      { from: at('08:00'), to: null },
    ]);
    expect(
      progressPeriods([], {
        ...ticket,
        repairStatus: 'CLOSED',
        closedAt: at('15:00'),
      }),
    ).toEqual([{ from: at('08:00'), to: at('15:00') }]);
  });

  it('fits a start into the first period it can fall in', () => {
    const periods = [
      { from: at('09:00'), to: at('11:00') },
      { from: at('13:00'), to: null },
    ];
    expect(fitToPeriod(periods, at('10:00'))).toEqual({
      from: at('10:00'),
      to: at('11:00'),
    });
    expect(fitToPeriod(periods, at('12:00'))).toEqual({
      from: at('13:00'),
      to: null,
    });
    expect(fitToPeriod([periods[0]], at('11:00'))).toBeNull();
  });
});

describe('fitStart (AC-2, AC-5, AC-12)', () => {
  const held = (
    repairTicketId: string,
    from: string,
    to: string | null,
  ): Held => ({
    id: `${repairTicketId}-${from}`,
    repairTicketId,
    startedAt: at(from),
    endedAt: to ? at(to) : null,
    capAt: at('17:00'),
  });

  it('switches off the clock on another ticket', () => {
    const a = held('A', '09:00', null);
    expect(fitStart([a], 'B', at('10:00'))).toMatchObject({
      switched: a,
      start: at('10:00'),
      until: null,
    });
  });

  it('answers the running clock of the same ticket', () => {
    const a = held('A', '09:00', null);
    expect(fitStart([a], 'A', at('10:00'))).toEqual({ alreadyRunning: a });
  });

  it('puts an earlier start in front of a running clock, ending where it begins', () => {
    for (const ticket of ['A', 'B']) {
      expect(
        fitStart([held('A', '10:00', null)], ticket, at('09:00')),
      ).toMatchObject({
        alreadyRunning: null,
        switched: null,
        start: at('09:00'),
        until: at('10:00'),
      });
    }
  });

  it('moves a start that overlaps to the end of the earlier time, and says so', () => {
    expect(
      fitStart(
        [held('A', '09:00', '10:20'), held('A', '10:20', '11:00')],
        'B',
        at('10:00'),
      ),
    ).toMatchObject({
      start: at('11:00'),
      trimmed: [{ from: at('10:00'), to: at('11:00') }],
    });
  });
});
