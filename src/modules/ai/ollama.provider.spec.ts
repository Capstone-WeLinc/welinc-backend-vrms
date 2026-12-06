import type { ConfigService } from '@nestjs/config';
import { testEnv, validateEnv, type Env } from '../../config/env';
import { EMBED_DIMENSIONS } from './ai-provider';
import { OllamaProvider } from './ollama.provider';

// covers: spec 0042 AC-1

function provider() {
  const env = validateEnv({ ...testEnv, AI_PROVIDER: 'ollama' });
  return new OllamaProvider({
    get: (key: keyof Env) => env[key],
  } as unknown as ConfigService<Env, true>);
}

const answer = (body: unknown, status = 200) =>
  jest
    .spyOn(global, 'fetch')
    .mockResolvedValue(new Response(JSON.stringify(body), { status }));

afterEach(() => jest.restoreAllMocks());

describe('OllamaProvider', () => {
  it('needs no key and uses the default models', () => {
    expect(provider()).toMatchObject({
      configured: true,
      generationModel: 'llama3.2:3b',
      embedModel: 'nomic-embed-text',
      generateTimeoutMs: 60_000,
    });
  });

  it('embeds with the tokens it reports', async () => {
    const fetch = answer({
      embeddings: [Array<number>(EMBED_DIMENSIONS).fill(1)],
      prompt_eval_count: 4,
    });
    const reply = await provider().embed(['brakes'], 'RETRIEVAL_DOCUMENT');
    expect(fetch.mock.calls[0][0]).toBe(
      'http://host.docker.internal:11434/api/embed',
    );
    expect(Math.hypot(...reply.value[0])).toBeCloseTo(1);
    expect(reply.tokensIn).toBe(4);
  });

  it('sends the schema as `format` and parses the reply', async () => {
    const fetch = answer({
      response: '{"a":1}',
      prompt_eval_count: 7,
      eval_count: 3,
    });
    const reply = await provider().generateJson('p', { type: 'object' });
    expect(JSON.parse(fetch.mock.calls[0][1]!.body as string)).toMatchObject({
      format: { type: 'object' },
      stream: false,
    });
    expect(reply).toEqual({ value: { a: 1 }, tokensIn: 7, tokensOut: 3 });
  });

  it.each([
    [500, 'DOWN'],
    [429, 'RATE_LIMITED'],
    [404, 'BAD_REPLY'],
  ])('reads a %i as %s', async (status, kind) => {
    answer({}, status);
    await expect(provider().generateJson('p', {})).rejects.toMatchObject({
      kind,
    });
  });

  it('reads no answer at all as DOWN', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(new TypeError('refused'));
    await expect(provider().generateJson('p', {})).rejects.toMatchObject({
      kind: 'DOWN',
    });
  });
});
