import type { ReportDefinition } from './report-types';
import { activeRepairs } from './report-definitions/active-repairs';
import { completedRepairs } from './report-definitions/completed-repairs';
import { holdsReport } from './report-definitions/holds';
import { mechanicWorkload } from './report-definitions/mechanic-workload';
import { outsourcedRepairs } from './report-definitions/outsourced-repairs';
import { overdueTickets } from './report-definitions/overdue-tickets';
import { repairCosts } from './report-definitions/repair-costs';
import { repairTickets } from './report-definitions/repair-tickets';
import { repairsPerVehicle } from './report-definitions/repairs-per-vehicle';

// Spec 0041: the one map of report definitions, in the landing page's group order (AC-2). The
// catalog route, the preview, the export and the subscription job read only this.
export const REPORT_DEFINITIONS: readonly ReportDefinition[] = [
  activeRepairs,
  overdueTickets,
  repairTickets,
  completedRepairs,
  // Spec 0049, AC-24
  holdsReport,
  repairsPerVehicle,
  repairCosts,
  outsourcedRepairs,
  mechanicWorkload,
];

export function findReport(key: string): ReportDefinition | undefined {
  return REPORT_DEFINITIONS.find((d) => d.key === key);
}
