import { Prisma, PrismaClient, ReportFrequency } from '@prisma/client';
import { findReport } from '../../src/modules/reports/report-registry';
import {
  coveredPeriod,
  nextSlot,
} from '../../src/modules/reports/subscription-schedule';
import {
  reportExportedEvent,
  savedReportEvent,
} from '../../src/modules/vrms/audit-events';
import { CHIEF, VRMS_ADMIN, type SeedPerson } from './shared-ids';
import { DAY, HOUR } from './random';

// Spec 0041, AC-43: the Reports page as a working office would have left it. The Admin keeps the
// cost and overdue views the owner asks for every month; the Chief keeps one crew view and wants
// the shop floor lists in the inbox each morning. No random draws: every row below is a decision,
// so the same story rebuilds on every seed.

const MANILA = 8 * HOUR;
/** The send hour the settings default to (reports.subscription_hour). */
const SEND_HOUR = 7;

export type PlannedSaved = {
  key: 'costs' | 'overdue' | 'marikina';
  owner: 'admin' | 'chief';
  reportKey: string;
  name: string;
  description: string;
  /** garageName turns into a garageId filter at write time */
  filters: Record<string, string>;
  garageName?: string;
  columns: string[];
  sort: { column: string; dir: 'asc' | 'desc' };
  shared: boolean;
  /** Days before now it was made (and shared) */
  madeDaysAgo: number;
};

/**
 * Three saved reports. The cost view is the monthly one the owner reads: Total first, the year so
 * far by month. The overdue view is the Admin's morning chase list. The Marikina view is the
 * Chief's own crew check, so it stays private.
 */
export const SAVED: PlannedSaved[] = [
  {
    key: 'costs',
    owner: 'admin',
    reportKey: 'repair-costs',
    name: 'Monthly garage costs',
    description: 'Closed repair spend by month for the owner review.',
    filters: { period: 'this_year', group: 'month' },
    columns: [
      'total',
      'period',
      'tickets',
      'parts',
      'labour',
      'shopCost',
      'average',
      'change',
    ],
    sort: { column: 'period', dir: 'asc' },
    shared: true,
    madeDaysAgo: 54,
  },
  {
    key: 'overdue',
    owner: 'admin',
    reportKey: 'overdue-tickets',
    name: 'Critical and high overdue',
    description: 'The late tickets that block a truck on the road.',
    filters: { priority: 'CRITICAL,HIGH' },
    columns: [
      'plate',
      'ticketId',
      'garage',
      'priority',
      'mechanics',
      'dueDate',
      'daysOverdue',
    ],
    sort: { column: 'daysOverdue', dir: 'desc' },
    shared: true,
    madeDaysAgo: 41,
  },
  {
    key: 'marikina',
    owner: 'chief',
    reportKey: 'mechanic-workload',
    name: 'Marikina team this month',
    description: 'Who holds what in the Marikina garage.',
    filters: { period: 'this_month' },
    garageName: 'Marikina',
    columns: [
      'mechanic',
      'openNow',
      'inProgressNow',
      'closed',
      'sentBack',
      'onTimePercent',
    ],
    sort: { column: 'openNow', dir: 'desc' },
    shared: false,
    madeDaysAgo: 29,
  },
];

export type PlannedSubscription = {
  owner: 'admin' | 'chief';
  reportKey: string;
  /** A saved report's key when the subscription follows it */
  saved?: PlannedSaved['key'];
  frequency: ReportFrequency;
  skipWhenEmpty: boolean;
  madeDaysAgo: number;
};

/**
 * Two daily snapshots for the Chief (the lists a shop floor opens the day with) and one monthly
 * for the Admin that follows the saved cost view. Only the overdue list skips an empty day: "no
 * overdue tickets" is not news, while a shop with no active repairs is worth knowing.
 */
export const SUBSCRIPTIONS: PlannedSubscription[] = [
  {
    owner: 'chief',
    reportKey: 'overdue-tickets',
    frequency: 'DAILY',
    skipWhenEmpty: true,
    madeDaysAgo: 36,
  },
  {
    owner: 'chief',
    reportKey: 'active-repairs',
    frequency: 'DAILY',
    skipWhenEmpty: false,
    madeDaysAgo: 33,
  },
  {
    owner: 'admin',
    reportKey: 'repair-costs',
    saved: 'costs',
    frequency: 'MONTHLY',
    skipWhenEmpty: false,
    madeDaysAgo: 52,
  },
];

export type PlannedExport = {
  daysAgo: number;
  /** Manila hour, decimal */
  hour: number;
  owner: 'admin' | 'chief';
  reportKey: string;
  format: 'csv' | 'xlsx' | 'pdf';
  rows: number;
  /** The filters in words, as the About sheet prints them */
  words: string;
  /** Column ids; empty means the report's default columns */
  columns?: string[];
  saved?: PlannedSaved['key'];
  failed?: 'PDF_TOO_MANY_ROWS';
};

/**
 * 25 exports in the last 60 days. The Chief (15) works the shop floor lists, so mostly CSV for a
 * quick look and Excel for the crew; the Admin (10) exports for the monthly review, so Excel and
 * PDF, three of them from the saved cost view. One PDF of a whole year of tickets hit the 2,000
 * row cap and failed. Rows are what the seeded shop holds on those days.
 */
export const EXPORTS: PlannedExport[] = [
  // Chief: 6 overdue lists (CSV), 5 active repairs, 4 workload
  ...[58, 51, 44, 37, 30, 23].map((d, i): PlannedExport => ({
    daysAgo: d,
    hour: 7.5 + i * 0.5,
    owner: 'chief',
    reportKey: 'overdue-tickets',
    format: 'csv',
    rows: [9, 12, 7, 14, 11, 8][i],
    words: '',
  })),
  ...[56, 49, 35, 21, 9].map((d, i): PlannedExport => ({
    daysAgo: d,
    hour: 8 + i * 0.75,
    owner: 'chief',
    reportKey: 'active-repairs',
    format: i === 2 ? 'xlsx' : 'csv',
    rows: [26, 31, 28, 34, 29][i],
    words: '',
  })),
  ...[
    [47, 'last_month', 'xlsx', 14],
    [33, 'this_month', 'xlsx', 14],
    [18, 'last_month', 'pdf', 14],
    [5, 'this_month', 'xlsx', 14],
  ].map(([d, p, f, r], i): PlannedExport => ({
    daysAgo: d as number,
    hour: 13 + i * 0.5,
    owner: 'chief',
    reportKey: 'mechanic-workload',
    format: f as PlannedExport['format'],
    rows: r as number,
    words: `{period:${p}}`,
  })),
  // Admin: 4 cost exports (3 from the saved view), 2 completed, 2 outsourced, 1 per truck, 1 failed
  {
    daysAgo: 52,
    hour: 10,
    owner: 'admin',
    reportKey: 'repair-costs',
    format: 'xlsx',
    rows: 9,
    words: '{period:this_year}; Grouped by month',
    saved: 'costs',
  },
  {
    daysAgo: 38,
    hour: 9.5,
    owner: 'admin',
    reportKey: 'repair-costs',
    format: 'pdf',
    rows: 10,
    words: '{period:this_year}; Grouped by month',
    saved: 'costs',
  },
  {
    daysAgo: 22,
    hour: 14,
    owner: 'admin',
    reportKey: 'repair-costs',
    format: 'xlsx',
    rows: 11,
    words: '{period:this_year}; Grouped by month',
    saved: 'costs',
  },
  {
    daysAgo: 12,
    hour: 11,
    owner: 'admin',
    reportKey: 'repair-costs',
    format: 'csv',
    rows: 2,
    words: '{period:last_year}; Grouped by year',
  },
  {
    daysAgo: 45,
    hour: 15,
    owner: 'admin',
    reportKey: 'completed-repairs',
    format: 'xlsx',
    rows: 118,
    words: '{period:last_month}',
  },
  {
    daysAgo: 16,
    hour: 15.5,
    owner: 'admin',
    reportKey: 'completed-repairs',
    format: 'csv',
    rows: 124,
    words: '{period:last_month}',
  },
  {
    daysAgo: 40,
    hour: 16,
    owner: 'admin',
    reportKey: 'outsourced-repairs',
    format: 'xlsx',
    rows: 21,
    words: '{period:last_month}',
  },
  {
    daysAgo: 10,
    hour: 16.25,
    owner: 'admin',
    reportKey: 'outsourced-repairs',
    format: 'pdf',
    rows: 19,
    words: '{period:last_month}',
  },
  {
    daysAgo: 27,
    hour: 9,
    owner: 'admin',
    reportKey: 'repairs-per-vehicle',
    format: 'xlsx',
    rows: 36,
    words: '{period:this_year}',
  },
  {
    daysAgo: 3,
    hour: 10.5,
    owner: 'admin',
    reportKey: 'repair-tickets',
    format: 'pdf',
    rows: 2412,
    words: '{period:last_year}',
    failed: 'PDF_TOO_MANY_ROWS',
  },
];

// The words above are templates: the period's real dates are filled in when the row is written
function manilaDay(t: number) {
  return new Date(t + MANILA).toISOString().slice(0, 10);
}

function monthBounds(now: number, back: number) {
  const w = new Date(now + MANILA);
  const from = Date.UTC(w.getUTCFullYear(), w.getUTCMonth() - back, 1);
  const to = Date.UTC(w.getUTCFullYear(), w.getUTCMonth() - back + 1, 1);
  return [from, to - DAY];
}

/** The export's "filters in words" for a given day (the period's dates are those of that day). */
export function wordsFor(exp: PlannedExport, at: number): string {
  const heading = (basis: string, from: number, to: number) =>
    `${basis} date ${manilaDay(from)} to ${manilaDay(to)}`;
  const m = /^\{period:(\w+)\}(.*)$/.exec(exp.words);
  if (!m) return `As of ${manilaDay(at)}`;
  const [, preset, rest] = m;
  const w = new Date(at + MANILA);
  const y = w.getUTCFullYear();
  const dateBasis = String(findReport(exp.reportKey)?.dateBasis ?? 'closed');
  const basis = dateBasis[0].toUpperCase() + dateBasis.slice(1);
  let range: [number, number];
  if (preset === 'this_month') range = [monthBounds(at, 0)[0], at];
  else if (preset === 'last_month')
    range = monthBounds(at, 1) as [number, number];
  else if (preset === 'last_year')
    range = [Date.UTC(y - 1, 0, 1), Date.UTC(y - 1, 11, 31)];
  else range = [Date.UTC(y, 0, 1), at];
  return `${heading(basis, range[0], range[1])}${rest}`;
}

function atManila(now: number, daysAgo: number, hour: number): number {
  const day = now - daysAgo * DAY;
  // Sunday is a day off for the office: its export moves to the Saturday before
  const sunday = new Date(day + MANILA).getUTCDay() === 0;
  const shifted = sunday ? day - DAY : day;
  const wall = new Date(shifted + MANILA);
  const midnight = Date.UTC(
    wall.getUTCFullYear(),
    wall.getUTCMonth(),
    wall.getUTCDate(),
  );
  return midnight - MANILA + Math.round(hour * HOUR);
}

export type ExportRow = ReturnType<typeof exportRow>;

function person(owner: 'admin' | 'chief'): SeedPerson {
  return owner === 'admin' ? VRMS_ADMIN : CHIEF;
}

const ROLE = { admin: 'ADMIN', chief: 'CHIEF_MECHANIC' } as const;

/** One REPORT_EXPORTED audit row, as the export service writes it. */
export function exportRow(
  exp: PlannedExport,
  now: number,
  savedNames: Map<string, { id: string; name: string }>,
) {
  const def = findReport(exp.reportKey);
  if (!def) throw new Error(`Unknown report ${exp.reportKey}`);
  const at = atManila(now, exp.daysAgo, exp.hour);
  const ids = exp.columns ?? def.columns.map((c) => c.id);
  const labels = ids.map((id) => def.columns.find((c) => c.id === id)?.label);
  const saved = exp.saved ? savedNames.get(exp.saved) : undefined;
  const words = wordsFor(exp, at);
  const name = (saved?.name ?? def.key)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const event = reportExportedEvent({
    report: def.key,
    format: exp.format,
    filters: words,
    columns: labels.join(', '),
    rows: exp.rows,
    fileName: `vrms_${name}_${manilaDay(at)}.${exp.format}`,
    outcome: exp.failed ? `failed: ${exp.failed}` : 'ok',
    query: `cols=${ids.join(',')}`,
    ...(saved && { savedReportId: saved.id, savedReportName: saved.name }),
  });
  const who = person(exp.owner);
  return {
    actorUserId: who.id,
    actorName: who.name,
    actorEmail: who.email,
    actorRole: ROLE[exp.owner],
    action: event.action,
    changes: event.changes as Prisma.InputJsonValue,
    note: event.note,
    createdAt: new Date(at),
  };
}

/** What the last send covered, from the cadence rules the job uses. */
export function lastSend(frequency: ReportFrequency, now: Date) {
  const covered = coveredPeriod(frequency, SEND_HOUR, now);
  const slot = new Date(
    (frequency === 'DAILY' ? covered.from : covered.to).getTime() +
      SEND_HOUR * HOUR,
  );
  return { slot, covered };
}

export async function seedReports(prisma: PrismaClient, now: number) {
  const clock = new Date(now);
  const garage = await prisma.garage.findFirst({
    where: { name: 'Marikina' },
    select: { id: true },
  });
  if (!garage) throw new Error('Reports seed needs the Marikina garage');

  const savedIds = new Map<string, { id: string; name: string }>();
  for (const s of SAVED) {
    const who = person(s.owner);
    const made = new Date(now - s.madeDaysAgo * DAY + 9 * HOUR);
    const filters: Record<string, string> = { ...s.filters };
    if (s.garageName) filters['garageId'] = garage.id;
    const row = await prisma.savedReport.create({
      data: {
        ownerUserId: who.id,
        ownerName: who.name,
        reportKey: s.reportKey,
        name: s.name,
        description: s.description,
        filters,
        columns: s.columns,
        sort: s.sort,
        shared: s.shared,
        sharedAt: s.shared ? made : null,
        updatedByUserId: who.id,
        updatedByName: who.name,
        createdAt: made,
        updatedAt: made,
      },
    });
    savedIds.set(s.key, { id: row.id, name: row.name });
    const trail = [
      savedReportEvent('SAVED_REPORT_CREATED', row, [
        { field: 'shared', before: null, after: String(s.shared) },
      ]),
      ...(s.shared ? [savedReportEvent('SAVED_REPORT_SHARED', row)] : []),
    ];
    for (const event of trail) {
      await prisma.auditLog.create({
        data: {
          actorUserId: who.id,
          actorName: who.name,
          actorEmail: who.email,
          actorRole: ROLE[s.owner],
          action: event.action,
          changes: event.changes as Prisma.InputJsonValue,
          note: event.note,
          createdAt: made,
        },
      });
    }
  }

  for (const sub of SUBSCRIPTIONS) {
    const saved = sub.saved ? savedIds.get(sub.saved) : undefined;
    const { slot, covered } = lastSend(sub.frequency, clock);
    const created = new Date(now - sub.madeDaysAgo * DAY + 10 * HOUR);
    await prisma.reportSubscription.create({
      data: {
        userId: person(sub.owner).id,
        reportKey: sub.reportKey,
        savedReportId: saved?.id ?? null,
        filters: saved ? Prisma.JsonNull : {},
        frequency: sub.frequency,
        skipWhenEmpty: sub.skipWhenEmpty,
        nextRunAt: nextSlot(sub.frequency, SEND_HOUR, clock),
        lastSentAt: slot > created ? slot : null,
        lastPeriodFrom: slot > created ? covered.from : null,
        lastPeriodTo: slot > created ? covered.to : null,
        createdAt: created,
      },
    });
  }

  const rows = EXPORTS.map((e) => exportRow(e, now, savedIds));
  await prisma.auditLog.createMany({ data: rows });
  console.log(
    `  Reports: ${SAVED.length} saved, ${SUBSCRIPTIONS.length} subscriptions, ${rows.length} exports\n`,
  );
}
