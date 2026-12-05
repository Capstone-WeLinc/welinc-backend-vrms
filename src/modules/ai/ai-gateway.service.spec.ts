import { FakeSettings } from '../../settings/settings.fake';
import type { PrismaService } from '../../shared/prisma.service';
import { AiGateway, AiPausedError } from './ai-gateway.service';
import { AiPauseService } from './ai-pause.service';
import { FakeAiProvider } from './ai-provider.fake';
import { AiProviderError } from './ai-provider';
import { fakeAiDb } from './ai-state.fake';

// covers: spec 0042 AC-2 and AC-5

const context = {
  feature: 'SUGGEST',
  trigger: 'BACKGROUND',
  userId: null,
} as const;

function setup() {
  const { db, state, calls } = fakeAiDb();
  const provider = new FakeAiProvider();
  provider.reply = { ok: true };
  const settings = new FakeSettings();
  const prisma = db as unknown as PrismaService;
  // Two server copies share one database
  const copy = () =>
    new AiGateway(
      prisma,
      settings,
      new AiPauseService(prisma, settings),
      provider,
    );
  const run = (gateway = copy()) =>
    gateway.generate(context, 'p', {}, (raw) => raw);
  const down = () => {
    provider.failWith = new AiProviderError('timeout', { kind: 'DOWN' });
  };
  return { state, calls, provider, copy, run, down };
}

const past = () => new Date(Date.now() - 1000);

describe('AiGateway', () => {
  it('logs one row per call and never the prompt', async () => {
    const { run, calls } = setup();
    await run();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ ...context, result: 'OK' });
    expect(JSON.stringify(calls[0])).not.toContain('prompt');
  });

  it('pauses after three failures in a row and skips the next call', async () => {
    const { run, down, state, calls, provider } = setup();
    down();
    for (let i = 0; i < 3; i++) await expect(run()).rejects.toThrow('timeout');
    expect(state.pausedUntil!.getTime()).toBeGreaterThan(Date.now());

    await expect(run()).rejects.toThrow(AiPausedError);
    expect(provider.prompts).toHaveLength(3);
    expect(calls.map((c) => c.result)).toEqual([
      'FAILED',
      'FAILED',
      'FAILED',
      'SKIPPED_PAUSED',
    ]);
  });

  it('counts a 429, and a success resets the count', async () => {
    const { run, state, calls, provider } = setup();
    provider.failWith = new AiProviderError('quota', { kind: 'RATE_LIMITED' });
    await expect(run()).rejects.toThrow('quota');
    expect(calls[0].result).toBe('RATE_LIMITED');
    expect(state.consecutiveFailures).toBe(1);

    provider.failWith = null;
    await run();
    expect(state.consecutiveFailures).toBe(0);
  });

  it('logs a reply that fails validation as FAILED without counting it', async () => {
    const { copy, state, calls } = setup();
    state.consecutiveFailures = 2;
    await expect(
      copy().generate(context, 'p', {}, () => {
        throw new AiProviderError('bad shape');
      }),
    ).rejects.toThrow('bad shape');
    expect(calls[0].result).toBe('FAILED');
    expect(state.consecutiveFailures).toBe(2);
    expect(state.pausedUntil).toBeNull();
  });

  it('lets only one trial through across two copies, and success clears the pause', async () => {
    const { run, copy, state, provider } = setup();
    state.consecutiveFailures = 3;
    state.pausedUntil = past();

    const results = await Promise.allSettled([run(copy()), run(copy())]);

    expect(provider.prompts).toHaveLength(1);
    expect(results.map((r) => r.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    expect(state).toMatchObject({
      consecutiveFailures: 0,
      pausedUntil: null,
      trialUntil: null,
    });
  });

  it('starts a new pause when the trial fails', async () => {
    const { run, down, state } = setup();
    state.consecutiveFailures = 3;
    state.pausedUntil = past();
    down();
    await expect(run()).rejects.toThrow('timeout');
    expect(state.pausedUntil.getTime()).toBeGreaterThan(Date.now());
    expect(state.trialUntil).toBeNull();
  });

  it('calls nothing and logs nothing with no key', async () => {
    const { run, provider, calls } = setup();
    provider.configured = false;
    await expect(run()).rejects.toThrow('not set up');
    expect(provider.prompts).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });
});
