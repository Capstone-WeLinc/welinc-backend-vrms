import { Injectable } from '@nestjs/common';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { PrismaService } from '../../shared/prisma.service';
import { canRunReport, holdsAll } from './report-context';
import { findReport } from './report-registry';
import { ReportsService } from './reports.service';

// Spec 0041, AC-44 and AC-45: what the /reports landing keeps per person. Every query is by the
// caller's own id, whatever keys they hold.

export const RECENT_EXPORTS = 10;

@Injectable()
export class ReportLandingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reports: ReportsService,
  ) {}

  /** A report the caller can no longer run is left out; its row stays. */
  async favorites(userId: string, ability: AppAbility): Promise<string[]> {
    const rows = await this.prisma.reportFavorite.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
    });
    return rows
      .map((r) => r.reportKey)
      .filter((key) => this.runnable(key, ability));
  }

  async star(key: string, userId: string, ability: AppAbility): Promise<void> {
    this.reports.definition(key, ability);
    await this.prisma.reportFavorite.createMany({
      data: [{ userId, reportKey: key }],
      skipDuplicates: true,
    });
  }

  /** Unstarring needs no extra keys, so a report that was lost can still be removed. */
  async unstar(key: string, userId: string): Promise<void> {
    this.reports.known(key);
    await this.prisma.reportFavorite.deleteMany({
      where: { userId, reportKey: key },
    });
  }

  /** The caller's export attempts, read from their audit rows. */
  async recentExports(userId: string, ability: AppAbility) {
    const rows = await this.prisma.auditLog.findMany({
      where: { actorUserId: userId, action: 'REPORT_EXPORTED' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: RECENT_EXPORTS,
      select: { id: true, changes: true, createdAt: true },
    });
    return rows.map((row) => {
      const facts = new Map(
        (row.changes as { field: string; after: string | null }[]).map((c) => [
          c.field,
          c.after,
        ]),
      );
      const reportKey = facts.get('report') ?? '';
      const count = facts.get('rows');
      const again =
        holdsAll(ability, ['reports.export']) &&
        this.runnable(reportKey, ability);
      return {
        id: row.id,
        reportKey,
        title: findReport(reportKey)?.title ?? reportKey,
        format: facts.get('format') ?? '',
        rows: count == null ? null : Number(count),
        outcome: facts.get('outcome') ?? '',
        createdAt: row.createdAt.toISOString(),
        query: again ? (facts.get('query') ?? null) : null,
      };
    });
  }

  private runnable(key: string, ability: AppAbility): boolean {
    const def = findReport(key);
    return !!def && canRunReport(def, ability);
  }
}
