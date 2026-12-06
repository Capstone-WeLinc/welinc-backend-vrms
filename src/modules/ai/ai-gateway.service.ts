import { Inject, Injectable, Logger } from '@nestjs/common';
import type { AiCallFeature, AiCallResult, AiTrigger } from '@prisma/client';
import { PrismaService } from '../../shared/prisma.service';
import { SettingsService } from '../../settings/settings.service';
import { AiPauseService } from './ai-pause.service';
import {
  AI_PROVIDER,
  type AiProvider,
  AiProviderError,
  AiReply,
  EmbedTask,
} from './ai-provider';

/** Who asked and why, written on the call's row. `userId` is null for background work. */
export type AiCallContext = {
  feature: AiCallFeature;
  trigger: AiTrigger;
  userId: string | null;
};

export const BACKGROUND_EMBED: AiCallContext = {
  feature: 'EMBED',
  trigger: 'BACKGROUND',
  userId: null,
};

/** The call was skipped because the shared pause is on. */
export class AiPausedError extends AiProviderError {
  constructor(readonly until: Date) {
    super('AI calls are paused');
    this.name = 'AiPausedError';
  }
}

/**
 * Every provider call goes through here (spec 0042, AC-2 and AC-5): the pause is asked first, one
 * ai_calls row is written, and the outcome feeds the pause. Prompts and texts are never stored.
 */
@Injectable()
export class AiGateway {
  private readonly logger = new Logger(AiGateway.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly pause: AiPauseService,
    @Inject(AI_PROVIDER) private readonly provider: AiProvider,
  ) {}

  /** The module is on and the provider has what it needs. The pause is asked separately. */
  get enabled(): boolean {
    return this.provider.configured && this.settings.isModuleOn('ai');
  }

  get generationModel() {
    return this.provider.generationModel;
  }

  get embedModel() {
    return this.provider.embedModel;
  }

  get longestCallMs() {
    return Math.max(
      this.provider.generateTimeoutMs,
      this.provider.embedTimeoutMs,
    );
  }

  pausedUntil(): Promise<Date | null> {
    return this.pause.status();
  }

  embed(
    context: AiCallContext,
    texts: string[],
    task: EmbedTask,
  ): Promise<number[][]> {
    return this.call(
      context,
      this.provider.embedModel,
      this.provider.embedTimeoutMs,
      () => this.provider.embed(texts, task),
      (vectors) => vectors,
    );
  }

  /** `validate` throws AiProviderError on a reply it can't use: logged FAILED, no pause count. */
  generate<R>(
    context: AiCallContext,
    prompt: string,
    schema: object,
    validate: (raw: unknown) => R,
  ): Promise<R> {
    return this.call(
      context,
      this.provider.generationModel,
      this.provider.generateTimeoutMs,
      () => this.provider.generateJson<unknown>(prompt, schema),
      validate,
    );
  }

  private async call<T, R>(
    context: AiCallContext,
    model: string,
    timeoutMs: number,
    run: () => Promise<AiReply<T>>,
    validate: (value: T) => R,
  ): Promise<R> {
    if (!this.provider.configured) {
      throw new AiProviderError('The AI provider is not set up');
    }
    const until = await this.pause.acquire(timeoutMs);
    if (until) {
      await this.log(context, model, 'SKIPPED_PAUSED', 0);
      throw new AiPausedError(until);
    }
    const started = Date.now();
    let reply: AiReply<T> | undefined;
    try {
      reply = await run();
      const result = validate(reply.value);
      await this.log(context, model, 'OK', Date.now() - started, reply);
      await this.pause.succeeded();
      return result;
    } catch (err) {
      const kind = err instanceof AiProviderError ? err.kind : 'BAD_REPLY';
      await this.log(
        context,
        model,
        kind === 'RATE_LIMITED' ? 'RATE_LIMITED' : 'FAILED',
        Date.now() - started,
        reply,
      );
      if (kind === 'BAD_REPLY') await this.pause.neither();
      else await this.pause.failed();
      throw err;
    }
  }

  // The numbers never fail a call
  private async log(
    context: AiCallContext,
    model: string,
    result: AiCallResult,
    latencyMs: number,
    reply?: AiReply<unknown>,
  ): Promise<void> {
    try {
      await this.prisma.aiCall.create({
        data: {
          ...context,
          model: model.slice(0, 60),
          result,
          latencyMs,
          tokensIn: reply?.tokensIn ?? null,
          tokensOut: reply?.tokensOut ?? null,
        },
      });
    } catch (err) {
      this.logger.warn(
        `Could not log an AI call: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
