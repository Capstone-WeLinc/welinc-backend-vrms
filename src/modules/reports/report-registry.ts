import type { ReportDefinition } from './report-types';
import { overdueTickets } from './report-definitions/overdue-tickets';

// Spec 0041: the one map of report definitions. The catalog route, the preview, the export and
// the subscription job read only this. The other seven land with build plan task 5.
export const REPORT_DEFINITIONS: readonly ReportDefinition[] = [overdueTickets];

export function findReport(key: string): ReportDefinition | undefined {
  return REPORT_DEFINITIONS.find((d) => d.key === key);
}
