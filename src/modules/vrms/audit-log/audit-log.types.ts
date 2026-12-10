import type { FieldLine, Summary, Value } from './audit-words';

// Spec 0045, Answer shapes: what the four audit log routes answer. The web copies these.

export type { Summary, Value };

export type AuditActorItem = {
  source: 'PERSON' | 'SYSTEM' | 'VMMS' | 'BMS';
  id: string | null;
  name: string;
  email: string | null;
  role: string | null;
};

export type AuditLogRow = {
  /** For a run, its newest row. */
  id: string;
  type: string;
  at: string;
  /** "Costs updated", or "9 steps ticked" for a run. */
  title: string;
  actor: AuditActorItem;
  summary: Summary;
  /** 1, or the size of the run. */
  count: number;
  ticket: { id: string; repairNumber: string } | null;
  truck: { id: string; plate: string; model: string } | null;
  garage: { id: string; name: string } | null;
  note: string | null;
};

export type AuditLogPage = {
  data: AuditLogRow[];
  nextCursor: string | null;
  /** Rows as listed (a run is 1); null when a cursor was sent. */
  total: number | null;
};

export type AuditLogDetail = AuditLogRow & {
  fields: FieldLine[];
  /** A run's rows, oldest first; empty otherwise. */
  items: { id: string; at: string; text: string }[];
  nearby: { id: string; at: string; summary: Summary }[];
  /** Whom a person row is about. */
  about: string | null;
  /** The ticket's newest move. */
  movedFrom: { garage: string; at: string } | null;
};

export type AuditChoices = {
  people: { id: string; name: string; role: string | null }[];
  roles: string[];
  trucks: { id: string; plate: string; model: string }[];
  changes: {
    category: string;
    label: string;
    types: { type: string; label: string }[];
  }[];
  worthChecking: string[];
  fields: { key: string; label: string }[];
};
