import { Injectable, OnModuleInit } from '@nestjs/common';
import type { AiJob } from '@prisma/client';
import { SettingsService } from '../../../settings/settings.service';
import { PrismaService } from '../../../shared/prisma.service';
import { AiGateway } from '../ai-gateway.service';
import { AiJobWorker } from '../jobs/ai-job-worker';
import {
  buildTidyPrompt,
  noteHash,
  TIDY_SCHEMA,
  validateTidy,
} from './tidy-rules';

/**
 * The TIDY job (spec 0042, AC-21): one job per ticket, one generation call for every issue whose
 * note waits. A result is written only while the issue still waits for the same note, so a late
 * result never overwrites a verifier's pick or a newer note.
 */
@Injectable()
export class TidyService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly ai: AiGateway,
    private readonly worker: AiJobWorker,
  ) {}

  onModuleInit() {
    this.worker.register(
      'TIDY',
      (job) => this.runJob(job),
      (job) => this.giveUp(job),
    );
  }

  async runJob(job: AiJob): Promise<void> {
    const waiting = await this.waiting(job.repairTicketId);
    if (!waiting.length) return;
    // Turned off while the job waited: nothing is tidied and nothing is left waiting
    if (!this.settings.get('ai.note_tidy')) {
      await this.settle(waiting, null);
      return;
    }
    const originals = waiting.map((i) => i.note);
    const results = await this.ai.generate(
      {
        feature: 'TIDY',
        trigger: job.manual ? 'MANUAL' : 'BACKGROUND',
        userId: job.requestedByUserId,
      },
      buildTidyPrompt(originals),
      TIDY_SCHEMA,
      (raw) => validateTidy(raw, originals),
    );
    await this.settle(waiting, results);
  }

  /** The job failed for good: every issue still waiting reads "Couldn't tidy". */
  async giveUp(job: AiJob): Promise<void> {
    await this.settle(await this.waiting(job.repairTicketId), null);
  }

  private async waiting(ticketId: string) {
    const rows = await this.prisma.repairIssue.findMany({
      where: { repairTicketId: ticketId, fixNoteTidyState: 'WAITING' },
      select: { id: true, resolutionNote: true, fixNoteTidyHash: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.flatMap((r) => {
      const note = r.resolutionNote?.trim();
      // A note that moved on since the send has a newer job behind it
      return note && r.fixNoteTidyHash === noteHash(note)
        ? [{ id: r.id, note, hash: r.fixNoteTidyHash }]
        : [];
    });
  }

  /** A null result list, or a null entry, is a note the AI could not tidy: FAILED. */
  private async settle(
    waiting: { id: string; hash: string }[],
    results: (string | null)[] | null,
  ): Promise<void> {
    for (const [i, issue] of waiting.entries()) {
      const tidy = results?.[i] ?? null;
      await this.prisma.repairIssue.updateMany({
        where: {
          id: issue.id,
          fixNoteTidyState: 'WAITING',
          fixNoteTidyHash: issue.hash,
        },
        data: tidy
          ? { fixNoteTidy: tidy, fixNoteTidyState: 'READY' }
          : { fixNoteTidyState: 'FAILED' },
      });
    }
  }
}
