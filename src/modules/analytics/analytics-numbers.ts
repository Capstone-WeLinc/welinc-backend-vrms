import {
  formatManilaDay,
  NUMBER_KEYS,
  type AnalyticsBucket,
  type AnalyticsPeriod,
  type AnalyticsPeriodRange,
  type DateStep,
  type NumberKey,
} from './analytics-period';

export {
  NUMBER_KEYS,
  type AnalyticsBucket,
  type AnalyticsPeriod,
  type AnalyticsPeriodRange,
  type NumberKey,
};

export interface AnalyticsQueryParams {
  period?: string;
  from?: string;
  to?: string;
  garageId?: string;
  categoryId?: string;
  // Spec 0051, AC-18: a truck model key
  model?: string;
}

export interface AnalyticsNumberSummary {
  key: NumberKey;
  value: number | null;
  sample: number;
  previous: number | null;
  previousSample: number;
  trend: (number | null)[];
}

export interface AnalyticsNumbersResponse {
  period: AnalyticsPeriodRange;
  minRepairs: number;
  numbers: AnalyticsNumberSummary[];
}

export interface AnalyticsClosedParts {
  inHouse: number;
  outside: number;
}

export interface AnalyticsSpendParts {
  parts: number;
  labour: number;
  outside: number;
}

export type AnalyticsSeriesParts = AnalyticsClosedParts | AnalyticsSpendParts;

export interface AnalyticsSeriesPoint {
  from: string;
  to: string;
  value: number | null;
  sample: number;
  previous: number | null;
  previousSample: number;
  parts: AnalyticsSeriesParts | null;
}

export interface AnalyticsGarageRow {
  id: string;
  name: string;
  value: number | null;
  sample: number;
  previous: number | null;
  previousSample: number;
}

export interface AnalyticsIssueTypeRow {
  id: string | null;
  name: string;
  value: number | null;
  sample: number;
}

export interface AnalyticsTruckRow {
  vehicleId: string;
  plate: string;
  model: string;
  garage: string;
  repairs: number;
  value: number;
}

/** Spec 0051, AC-20: one truck model's row; for `repeat` `count` is its comeback tickets. */
export interface AnalyticsModelRow {
  key: string;
  label: string;
  trucks: number;
  value: number | null;
  sample: number;
  count: number;
}

/** Spec 0051, AC-25: `key` is the part key; the share is null under `analytics.min_repairs`. */
export interface AnalyticsPartRow {
  key: string;
  name: string;
  listed: boolean;
  units: number;
  repairs: number;
  neededAgain: number;
  neededAgainShare: number | null;
}

/** Spec 0051, AC-27: a part to keep on hand, over the last 90 days. */
export interface KeepOnHandRow {
  key: string;
  name: string;
  listed: boolean;
  units: number;
  repairs: number;
  perMonth: number;
  models: string[];
  holds: number;
  heldDays: number;
}

export interface AnalyticsGuideRow {
  entryId: string;
  name: string;
  shown: number;
  used: number;
}

export interface AnalyticsNumberDetail {
  period: AnalyticsPeriodRange;
  minRepairs: number;
  bucket: AnalyticsBucket;
  value: number | null;
  sample: number;
  previous: number | null;
  previousSample: number;
  series: AnalyticsSeriesPoint[];
  garages: AnalyticsGarageRow[];
  issueTypes: AnalyticsIssueTypeRow[];
  trucks: AnalyticsTruckRow[];
  models?: AnalyticsModelRow[];
  guides?: AnalyticsGuideRow[];
  repeatDays?: number;
  // Spec 0051, AC-32: only for `replaced`
  topParts?: AnalyticsPartRow[];
  keepOnHand?: KeepOnHandRow[];
  lumpSumRepairs?: number;
  keepOnHandLumpSumRepairs?: number;
}

export interface AnalyticsChoice {
  id: string;
  name: string;
}

/** Spec 0051, AC-18: `id` is the model key, `name` its most common spelling. */
export interface AnalyticsModelChoice extends AnalyticsChoice {
  trucks: number;
}

export interface AnalyticsChoices {
  garages: AnalyticsChoice[];
  issueTypes: AnalyticsChoice[];
  models: AnalyticsModelChoice[];
}

export type TicketRollup = {
  tickets: number;
  outsideTickets: number;
  sumDays: number;
  avgDays: number | null;
  onTime: number;
  late: number;
  partsCost: number;
  labourCost: number;
  outsideCost: number;
  totalCost: number;
  repeatTickets: number;
  issues: number;
  missedIssues: number;
};

export type AiRollup = {
  shown: number;
  used: number;
};

export const EMPTY_TICKET_ROLLUP: TicketRollup = {
  tickets: 0,
  outsideTickets: 0,
  sumDays: 0,
  avgDays: null,
  onTime: 0,
  late: 0,
  partsCost: 0,
  labourCost: 0,
  outsideCost: 0,
  totalCost: 0,
  repeatTickets: 0,
  issues: 0,
  missedIssues: 0,
};

export const EMPTY_AI_ROLLUP: AiRollup = { shown: 0, used: 0 };

export type TicketNumberKey = Exclude<NumberKey, 'ai' | 'replaced'>;

const HIGHEST_FIRST: ReadonlySet<NumberKey> = new Set([
  'closed',
  'days',
  'spend',
  'repeat',
  'replaced',
]);

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

export function measureTicketNumber(
  key: TicketNumberKey,
  rollup: TicketRollup,
  minRepairs: number,
): { value: number | null; sample: number } {
  switch (key) {
    case 'closed':
      return { value: rollup.tickets, sample: rollup.tickets };
    case 'spend':
      return { value: round2(rollup.totalCost), sample: rollup.tickets };
    case 'days': {
      const sample = rollup.tickets;
      if (sample < minRepairs || sample === 0) return { value: null, sample };
      return {
        value: rollup.avgDays ?? round1(rollup.sumDays / sample),
        sample,
      };
    }
    case 'ontime': {
      const sample = rollup.onTime + rollup.late;
      if (sample < minRepairs || sample === 0) return { value: null, sample };
      return { value: (rollup.onTime / sample) * 100, sample };
    }
    case 'repeat': {
      const sample = rollup.tickets;
      if (sample < minRepairs || sample === 0) return { value: null, sample };
      return { value: (rollup.repeatTickets / sample) * 100, sample };
    }
    case 'first': {
      const sample = rollup.issues;
      if (sample < minRepairs || sample === 0) return { value: null, sample };
      return {
        value: ((rollup.issues - rollup.missedIssues) / sample) * 100,
        sample,
      };
    }
  }
}

export function measureAiNumber(
  rollup: AiRollup,
  minRepairs: number,
): { value: number | null; sample: number } {
  const sample = rollup.shown;
  if (sample < minRepairs || sample === 0) return { value: null, sample };
  return { value: (rollup.used / sample) * 100, sample };
}

export function seriesPartsForTicket(
  key: TicketNumberKey,
  rollup: TicketRollup,
  showOutsideCosts: boolean,
): AnalyticsSeriesParts | null {
  if (key === 'closed') {
    return {
      inHouse: rollup.tickets - rollup.outsideTickets,
      outside: rollup.outsideTickets,
    };
  }
  if (key === 'spend') {
    if (!showOutsideCosts) return null;
    return {
      parts: round2(rollup.partsCost),
      labour: round2(rollup.labourCost),
      outside: round2(rollup.outsideCost),
    };
  }
  return null;
}

export function buildTicketSeries(
  key: TicketNumberKey,
  currentSteps: DateStep[],
  currentByStep: ReadonlyMap<number, TicketRollup>,
  previousSteps: DateStep[],
  previousByStep: ReadonlyMap<number, TicketRollup>,
  minRepairs: number,
  showOutsideCosts: boolean,
): AnalyticsSeriesPoint[] {
  return currentSteps.map((step, i) => {
    const curRollup = currentByStep.get(i + 1) ?? EMPTY_TICKET_ROLLUP;
    const cur = measureTicketNumber(key, curRollup, minRepairs);
    const prev =
      i < previousSteps.length
        ? measureTicketNumber(
            key,
            previousByStep.get(i + 1) ?? EMPTY_TICKET_ROLLUP,
            minRepairs,
          )
        : { value: null, sample: 0 };
    return {
      from: formatManilaDay(step.from),
      to: formatManilaDay(step.to),
      value: cur.value,
      sample: cur.sample,
      previous: prev.value,
      previousSample: prev.sample,
      parts: seriesPartsForTicket(key, curRollup, showOutsideCosts),
    };
  });
}

export function buildAiSeries(
  currentSteps: DateStep[],
  currentByStep: ReadonlyMap<number, AiRollup>,
  previousSteps: DateStep[],
  previousByStep: ReadonlyMap<number, AiRollup>,
  minRepairs: number,
): AnalyticsSeriesPoint[] {
  return currentSteps.map((step, i) => {
    const cur = measureAiNumber(
      currentByStep.get(i + 1) ?? EMPTY_AI_ROLLUP,
      minRepairs,
    );
    const prev =
      i < previousSteps.length
        ? measureAiNumber(
            previousByStep.get(i + 1) ?? EMPTY_AI_ROLLUP,
            minRepairs,
          )
        : { value: null, sample: 0 };
    return {
      from: formatManilaDay(step.from),
      to: formatManilaDay(step.to),
      value: cur.value,
      sample: cur.sample,
      previous: prev.value,
      previousSample: prev.sample,
      parts: null,
    };
  });
}

/** Worst first; null ("Too few repairs") rows always go last. */
export function sortBreakdownRows<
  T extends { name: string; value: number | null; sample: number },
>(key: NumberKey, rows: readonly T[]): T[] {
  const highFirst = HIGHEST_FIRST.has(key);
  return [...rows].sort((a, b) => {
    if ((a.value === null) !== (b.value === null)) {
      return a.value === null ? 1 : -1;
    }
    if (a.value !== null && b.value !== null && a.value !== b.value) {
      return highFirst ? b.value - a.value : a.value - b.value;
    }
    return b.sample - a.sample || a.name.localeCompare(b.name);
  });
}

export function visibleNumberKeys(options: {
  showCosts: boolean;
  aiEnabled: boolean;
}): NumberKey[] {
  return NUMBER_KEYS.filter((key) => {
    if (key === 'spend' && !options.showCosts) return false;
    if (key === 'ai' && !options.aiEnabled) return false;
    return true;
  });
}
