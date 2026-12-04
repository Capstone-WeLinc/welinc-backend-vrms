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
  | 'priority';

export type ReportGroup = 'Daily operations' | 'Repairs' | 'Costs' | 'People';

export type FilterName =
  | 'period'
  | 'garageId'
  | 'status'
  | 'priority'
  | 'vehicleId'
  | 'mechanicId'
  | 'categoryId'
  | 'sourcing'
  | 'shopId'
  | 'verifiedBy'
  | 'dueResult'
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
};

export type Frequency = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';

export type ReportFilters = {
  garageId?: string[];
  status?: string[];
  priority?: string[];
  mechanicId?: string[];
  categoryId?: string[];
  sourcing?: string[];
  [name: string]: string[] | undefined;
};

export type ReportContext = {
  now: Date;
  /** Null for snapshot reports */
  period: { from: Date; to: Date } | null;
  periodPreset: PeriodPreset | null;
  filters: ReportFilters;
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
  dueSoonHours: number;
  /** A SQL boolean over `t` (repair_tickets): the rows the caller may read (AC-32) */
  scope: Prisma.Sql;
};

export type ReportRow = Record<string, string | number | null>;

export type ReportDefinition = {
  key: string;
  title: string;
  description: string;
  group: ReportGroup;
  dateBasis: 'created' | 'closed' | 'due' | 'sent' | 'none';
  filters: FilterName[];
  columns: ColumnDef[];
  defaultSort: { key: string; dir: 'asc' | 'desc' };
  /** Sort key → fixed SQL expression; never built from the request */
  sortSql: Record<string, Prisma.Sql>;
  summary: SummaryDef[];
  frequencies: Frequency[];
  /** Keys beyond reports.view the report needs to run at all (AC-31) */
  extraKeys: PermissionKey[];
  /** Rows of one page, already shaped by column id (all columns; the service trims) */
  rows(tx: Prisma.TransactionClient, ctx: ReportContext): Promise<ReportRow[]>;
  count(tx: Prisma.TransactionClient, ctx: ReportContext): Promise<number>;
  summarize(
    tx: Prisma.TransactionClient,
    ctx: ReportContext,
  ): Promise<Record<string, number | null>>;
};
