import type { Prisma } from '@prisma/client';
import type { PermissionKey } from '../../auth/permissions/catalog';
import type { PeriodPreset } from './period';

// Spec 0041, Feature design: what a report definition is. One definition per report; the
// preview, every export format and every subscription send read it through the registry.

export type ColumnType =
  | 'text'
  | 'date'
  | 'datetime'
  | 'peso'
  | 'int'
  | 'decimal'
  | 'percent'
  | 'plate'
  | 'status'
  | 'priority'
  // Spec 0049, AC-24: whole minutes, read as days and hours ("2 d 5 h")
  | 'duration';

export type ReportGroup = 'Daily operations' | 'Repairs' | 'Costs' | 'People';

export type FilterName =
  | 'period'
  | 'garageId'
  | 'status'
  | 'priority'
  | 'vehicleId'
  | 'mechanicId'
  | 'categoryId'
  // Spec 0051, AC-19: a truck model key
  | 'model'
  | 'sourcing'
  | 'shopId'
  | 'reasonId'
  | 'verifiedBy'
  | 'dueResult'
  // Spec 0049, AC-24: the Holds report's PENDING, CONFIRMED or REJECTED
  | 'decision'
  | 'repeatRepair'
  | 'fixedFirstTime'
  | 'dateBy'
  | 'group';

export type ColumnDef = {
  id: string;
  label: string;
  type: ColumnType;
  default: boolean;
  /** SQL sort key name (see ReportDefinition.sortSql); absent when the column can't be sorted */
  sortable: boolean;
  /** Every key listed must be held; money columns name ticket.costs.view (AC-33) */
  requires?: PermissionKey[];
};

export type SummaryDef = {
  id: string;
  label: string;
  type: ColumnType;
  requires?: PermissionKey[];
  /** A caption link sets this filter (spec 0041, Headline per report) */
  drill?: { filter: string; value: string };
  /** For a percent: the `summarize` keys holding the two counts behind it */
  ratio?: { count: string; of: string };
};

/** The counts behind a percent tile: "36 of 40". */
export type Ratio = { count: number; of: number };

export type Frequency = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';

export type ReportFilters = {
  garageId?: string[];
  status?: string[];
  priority?: string[];
  mechanicId?: string[];
  categoryId?: string[];
  sourcing?: string[];
  repeatRepair?: string[];
  fixedFirstTime?: string[];
  [name: string]: string[] | undefined;
};

export type ReportContext = {
  now: Date;
  /** Null for snapshot reports */
  period: { from: Date; to: Date } | null;
  periodPreset: PeriodPreset | null;
  filters: ReportFilters;
  /** Which ticket date the period reads (repair-tickets) */
  dateBy: 'created' | 'closed' | 'due';
  /** How repair-costs groups */
  group: 'month' | 'year';
  /** The columns shown, requested ∩ allowed, in requested order */
  columns: ColumnDef[];
  hiddenForRole: number;
  summary: SummaryDef[];
  sort: { key: string; dir: 'asc' | 'desc' };
  page: number;
  limit: number;
  /** Unknown columns, filters or values named in the request (AC-34) */
  ignored: { columns: string[]; filters: string[] };
  userId: string;
  showCosts: boolean;
  /** ticket.costs.view and ticket.outsource.costs: outside shop money (AC-33) */
  showOutsideCosts: boolean;
  dueSoonHours: number;
  /** What a known fix's usual time is worked out with (spec 0039, AC-26) */
  usualTime: { minSamples: number; gapPercent: number };
  /** A SQL boolean over `t` (repair_tickets): the rows the caller may read (AC-32) */
  scope: Prisma.Sql;
  /** Spec 0046: the garages a limited caller works in; null (or absent) for every garage */
  garages?: readonly string[] | null;
};

/** A value as the database returns it; the engine turns dates into ISO strings. */
export type ReportRow = Record<string, string | number | Date | null>;

/** One sortable column: the column of `source` it orders by and that column's SQL type. */
export type SortDef = {
  column: string;
  cast: 'text' | 'int4' | 'float8' | 'timestamptz';
};

export type ReportDefinition = {
  key: string;
  title: string;
  description: string;
  group: ReportGroup;
  dateBasis: 'created' | 'closed' | 'due' | 'sent' | 'started' | 'none';
  filters: FilterName[];
  /** The values the dueResult filter takes on this report */
  dueResults?: string[];
  columns: ColumnDef[];
  defaultSort: { key: string; dir: 'asc' | 'desc' };
  /** Sort key → a fixed column of `source`; never built from the request */
  sorts: Record<string, SortDef>;
  summary: SummaryDef[];
  frequencies: Frequency[];
  /** Keys beyond reports.view the report needs to run at all (AC-31) */
  extraKeys: PermissionKey[];
  /**
   * The whole result as one SELECT: a quoted column per column id, a unique text "_id", and the
   * hidden columns the sorts and the summary read. Count, pages and export batches all wrap it.
   */
  source(ctx: ReportContext): Prisma.Sql;
  /** Excel also gets an Issues sheet for the exported tickets; "_id" is then the ticket id */
  issuesSheet?: boolean;
  /** Numbers, or text for a text tile (spec 0049's top reason) */
  summarize(
    tx: Prisma.TransactionClient,
    ctx: ReportContext,
  ): Promise<Record<string, number | string | null>>;
  /** Repair costs only: the bold last row */
  totals?(tx: Prisma.TransactionClient, ctx: ReportContext): Promise<ReportRow>;
  /**
   * Spec 0049, AC-24: an optional small table under the summary strip (the Holds report's "Time
   * on hold by reason"), under the same filters. The preview returns it, Excel writes it as its
   * own sheet and the PDF as a section after the table.
   */
  breakdown?(
    tx: Prisma.TransactionClient,
    ctx: ReportContext,
  ): Promise<ReportBreakdown>;
};

/** Spec 0049, AC-24: a report's breakdown table. */
export type ReportBreakdown = {
  title: string;
  columns: { id: string; label: string; type: ColumnType }[];
  rows: ReportRow[];
};
