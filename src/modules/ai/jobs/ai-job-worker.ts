import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type { AiJob, AiJobKind } from '@prisma/client';
import { reportJobFailure } from '../../../monitoring/job-failure';
import { SettingsService } from '../../../settings/settings.service';
import { AiGateway, AiPausedError } from '../ai-gateway.service';
import { AiJobQueue, LEASE_MS } from './ai-job-queue';

/** Does one job's work. A throw is a failed try; AiPausedError waits without using one. */
export type AiJobHandler = (job: AiJob) => Promise<void>;

/** Jobs taken per tick, so one busy tick never runs away with the free quota. */
const PER_TICK = 5;

/** Spec 0042, AC-6: every 5 seconds, run the waiting AI jobs. */
@Injectable()
export class AiJobWorker implements OnModuleInit {
  private readonly logger = new Logger(AiJobWorker.name);
  private readonly handlers = new Map<AiJobKind, AiJobHandler>();
  private readonly giveUps = new Map<AiJobKind, AiJobHandler>();
  private running = false;

  constructor(
    private readonly queue: AiJobQueue,
    private readonly ai: AiGateway,
    private readonly settings: SettingsService,
  ) {}

  onModuleInit() {
    const longest = this.ai.longestCallMs;
    if (longest >= LEASE_MS) {
      this.logger.warn(
        `A provider call may take ${longest} ms, which is not under the ${LEASE_MS} ms job lease: lower OLLAMA_TIMEOUT_MS`,
      );
    }
  }

  /** `giveUp` runs once when the job has failed for good (the third failed try). */
  register(
    kind: AiJobKind,
    handler: AiJobHandler,
    giveUp?: AiJobHandler,
  ): void {
    this.handlers.set(kind, handler);
    if (giveUp) this.giveUps.set(kind, giveUp);
  }

  @Cron('*/5 * * * * *')
  async tick(): Promise<void> {
    if (this.running || !this.handlers.size) return;
    this.running = true;
    try {
      await this.settings.load();
      // With AI off or no key, jobs simply wait
      if (!this.ai.enabled) return;
      for (let i = 0; i < PER_TICK; i++) {
        const job = await this.queue.claim([...this.handlers.keys()]);
        if (!job) break;
        await this.run(job);
      }
    } catch (err) {
      this.logger.warn(`AI jobs stopped: ${message(err)}`);
      reportJobFailure('ai-jobs', err);
    } finally {
      this.running = false;
    }
  }

  private async run(job: AiJob): Promise<void> {
    try {
      await this.handlers.get(job.kind)!(job);
      await this.queue.finish(job);
    } catch (err) {
      if (err instanceof AiPausedError) {
        await this.queue.defer(job, err.until);
        return;
      }
      this.logger.warn(
        `${job.kind} job on ${job.repairTicketId} failed: ${message(err)}`,
      );
      if (await this.queue.fail(job, message(err))) {
        reportJobFailure('ai-jobs', err);
        try {
          await this.giveUps.get(job.kind)?.(job);
        } catch (giveUpErr) {
          this.logger.warn(`${job.kind} give up failed: ${message(giveUpErr)}`);
        }
      }
    }
  }
}

const message = (err: unknown) =>
  err instanceof Error ? err.message : String(err);
