import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env';
import {
  AiProvider,
  AiProviderError,
  AiReply,
  checkedVectors,
  EMBED_BATCH_SIZE,
  failureKind,
} from './ai-provider';

type EmbedBody = { embeddings?: number[][]; prompt_eval_count?: number };
type GenerateBody = {
  response?: string;
  prompt_eval_count?: number;
  eval_count?: number;
};

/**
 * Ollama, a model on your own computer (spec 0042, AC-1), over its HTTP API. Nothing is checked at
 * startup: whether it answers is judged call by call through the pause.
 */
@Injectable()
export class OllamaProvider implements AiProvider {
  private readonly url: string;
  readonly generationModel: string;
  readonly embedModel: string;
  readonly configured = true;
  readonly generateTimeoutMs: number;
  readonly embedTimeoutMs: number;

  constructor(config: ConfigService<Env, true>) {
    this.url = config.get('OLLAMA_URL', { infer: true }).replace(/\/+$/, '');
    this.generationModel = config.get('OLLAMA_MODEL', { infer: true });
    this.embedModel = config.get('OLLAMA_EMBED_MODEL', { infer: true });
    this.generateTimeoutMs = config.get('OLLAMA_TIMEOUT_MS', { infer: true });
    this.embedTimeoutMs = this.generateTimeoutMs;
  }

  // The local embed models take no task type, so the interface's second argument is left out
  async embed(texts: string[]): Promise<AiReply<number[][]>> {
    if (texts.length > EMBED_BATCH_SIZE) {
      throw new AiProviderError(
        `At most ${EMBED_BATCH_SIZE} texts per embed call`,
      );
    }
    const body = await this.post<EmbedBody>(
      '/api/embed',
      { model: this.embedModel, input: texts },
      this.embedTimeoutMs,
    );
    return {
      value: checkedVectors(body.embeddings, texts.length),
      tokensIn: body.prompt_eval_count ?? null,
      tokensOut: null,
    };
  }

  async generateJson<T>(prompt: string, schema: object): Promise<AiReply<T>> {
    const body = await this.post<GenerateBody>(
      '/api/generate',
      { model: this.generationModel, prompt, format: schema, stream: false },
      this.generateTimeoutMs,
    );
    if (!body.response) throw new AiProviderError('The reply had no text');
    let value: T;
    try {
      value = JSON.parse(body.response) as T;
    } catch (cause) {
      throw new AiProviderError('The reply was not valid JSON', { cause });
    }
    return {
      value,
      tokensIn: body.prompt_eval_count ?? null,
      tokensOut: body.eval_count ?? null,
    };
  }

  private async post<R>(
    path: string,
    payload: object,
    timeoutMs: number,
  ): Promise<R> {
    let response: Response;
    try {
      response = await fetch(`${this.url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      throw new AiProviderError('Ollama did not answer', {
        cause,
        kind: 'DOWN',
      });
    }
    if (!response.ok) {
      throw new AiProviderError(`Ollama answered ${response.status}`, {
        kind: failureKind(response.status),
      });
    }
    try {
      return (await response.json()) as R;
    } catch (cause) {
      throw new AiProviderError('The reply was not valid JSON', { cause });
    }
  }
}
