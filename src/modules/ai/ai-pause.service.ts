import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../shared/prisma.service';
import { SettingsService } from '../../settings/settings.service';

type State = {
  consecutiveFailures: number;
  pausedUntil: Date | null;
  trialUntil: Date | null;
};

/** How long every caller should still treat the provider as paused, or null. */
export function pausedUntil(state: State, now: Date): Date | null {
  if (state.pausedUntil && state.pausedUntil > now) return state.pausedUntil;
  if (state.pausedUntil && state.trialUntil && state.trialUntil > now) {
    return state.trialUntil;
  }
  return null;
}

/**
 * The shared pause (spec 0042, AC-2), a circuit breaker kept in one row so every server copy sees
 * it. Writes that decide anything take the row lock; only one trial runs at a time.
 */
@Injectable()
export class AiPauseService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  /** Null when the provider may be called now. */
  async status(now = new Date()): Promise<Date | null> {
    const state = await this.read();
    return state ? pausedUntil(state, now) : null;
  }

  /**
   * Asks to make one call. Answers null when allowed, else when to try again. After a pause ends,
   * the first caller takes the trial for as long as its call may last.
   */
  async acquire(timeoutMs: number): Promise<Date | null> {
    const state = await this.read();
    if (!state?.pausedUntil) return null;
    return this.locked(async (tx, current) => {
      const now = new Date();
      if (!current.pausedUntil) return null;
      const until = pausedUntil(current, now);
      if (until) return until;
      await tx.aiProviderState.update({
        where: { id: 1 },
        data: { trialUntil: new Date(now.getTime() + timeoutMs) },
      });
      return null;
    });
  }

  /** A success from any call resets the count and clears the pause. */
  async succeeded(): Promise<void> {
    await this.prisma.aiProviderState.updateMany({
      where: {
        id: 1,
        OR: [
          { consecutiveFailures: { gt: 0 } },
          { pausedUntil: { not: null } },
        ],
      },
      data: { consecutiveFailures: 0, pausedUntil: null, trialUntil: null },
    });
  }

  /** A timeout, network error, 5xx or 429. Enough in a row, or a failed trial, pauses. */
  async failed(): Promise<void> {
    await this.settings.load();
    const limit = this.settings.get('ai.pause_after_failures');
    const minutes = this.settings.get('ai.pause_minutes');
    await this.locked(async (tx, current) => {
      const now = new Date();
      const failures = current.consecutiveFailures + 1;
      // A late failure from a call made before the pause never stretches it
      const alreadyPaused = !!current.pausedUntil && current.pausedUntil > now;
      const opens =
        !alreadyPaused && (!!current.pausedUntil || failures >= limit);
      await tx.aiProviderState.update({
        where: { id: 1 },
        data: {
          consecutiveFailures: failures,
          lastFailureAt: now,
          ...(opens
            ? {
                pausedUntil: new Date(now.getTime() + minutes * 60_000),
                trialUntil: null,
              }
            : {}),
        },
      });
    });
  }

  /** A reply that counts as neither: only frees a trial so the next caller can try. */
  async neither(): Promise<void> {
    await this.prisma.aiProviderState.updateMany({
      where: { id: 1, trialUntil: { not: null } },
      data: { trialUntil: null },
    });
  }

  private read(): Promise<State | null> {
    return this.prisma.aiProviderState.findUnique({ where: { id: 1 } });
  }

  private locked<R>(
    work: (tx: Prisma.TransactionClient, state: State) => Promise<R>,
  ): Promise<R> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM ai_provider_state WHERE id = 1 FOR UPDATE`;
      const state = await tx.aiProviderState.findUniqueOrThrow({
        where: { id: 1 },
      });
      return work(tx, state);
    });
  }
}
