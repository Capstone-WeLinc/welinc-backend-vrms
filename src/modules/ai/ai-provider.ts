// Spec 0013: the one seam between VRMS and an AI provider. Only src/modules/ai/ talks to one.

export const AI_PROVIDER = Symbol('AI_PROVIDER');

/** Every vector is this long, so similarity only ever compares like with like. */
export const EMBED_DIMENSIONS = 768;

/** Up to this many texts go in one embed call (100 hit the free tier per minute limit, spec 0013). */
export const EMBED_BATCH_SIZE = 50;

export type EmbedTask = 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY';

/** A provider's answer and the tokens it reported, null when it reports none (AC-5). */
export interface AiReply<T> {
  value: T;
  tokensIn: number | null;
  tokensOut: number | null;
}

export interface AiProvider {
  /** The generation model's name, stored on each result. */
  readonly generationModel: string;
  /** The embedding model's name; a stored vector from another model is stale. */
  readonly embedModel: string;
  /** False when the provider has no settings to call with (Gemini with no key). */
  readonly configured: boolean;
  /** The longest one call may take; a pause trial and a job lease are sized from these. */
  readonly generateTimeoutMs: number;
  readonly embedTimeoutMs: number;
  /** One normalized vector of EMBED_DIMENSIONS per text, in order. */
  embed(texts: string[], task: EmbedTask): Promise<AiReply<number[][]>>;
  /** A JSON answer matching the plain JSON Schema, parsed but not yet validated. */
  generateJson<T>(prompt: string, schema: object): Promise<AiReply<T>>;
}

/**
 * What a failure means for the pause (spec 0042, AC-2): DOWN (timeout, network, 5xx) and
 * RATE_LIMITED (429) count; BAD_REPLY (a reply that is unusable, or another 4xx) counts as neither.
 */
export type AiFailureKind = 'DOWN' | 'RATE_LIMITED' | 'BAD_REPLY';

/** Any provider failure: network, timeout, 4xx or 5xx, a safety block, or a malformed reply. */
export class AiProviderError extends Error {
  readonly kind: AiFailureKind;

  constructor(
    message: string,
    options?: { cause?: unknown; kind?: AiFailureKind },
  ) {
    super(message, options);
    this.name = 'AiProviderError';
    this.kind = options?.kind ?? 'BAD_REPLY';
  }
}

/** The kind for an HTTP status; no status means the call never got an answer. */
export function failureKind(status: number | undefined): AiFailureKind {
  if (status === 429) return 'RATE_LIMITED';
  if (status === undefined || status >= 500) return 'DOWN';
  return 'BAD_REPLY';
}

/** Scales a vector to length 1; cosine similarity then reads the same for every model. */
export function normalize(vector: number[]): number[] {
  const length = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
  if (!length)
    throw new AiProviderError('The provider returned an empty vector');
  return vector.map((v) => v / length);
}

/** Checks a reply has one vector of the right length per text, then normalizes each. */
export function checkedVectors(
  vectors: (number[] | undefined)[] | undefined,
  count: number,
): number[][] {
  if (!vectors || vectors.length !== count) {
    throw new AiProviderError(
      `Expected ${count} embeddings, got ${vectors?.length ?? 0}`,
    );
  }
  return vectors.map((vector) => {
    if (!vector || vector.length !== EMBED_DIMENSIONS) {
      throw new AiProviderError(
        `Expected ${EMBED_DIMENSIONS} values, got ${vector?.length ?? 0}`,
      );
    }
    return normalize(vector);
  });
}
