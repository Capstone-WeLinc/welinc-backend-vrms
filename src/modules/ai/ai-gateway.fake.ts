import type { AiGateway } from './ai-gateway.service';
import type { FakeAiProvider } from './ai-provider.fake';

/** The gateway with no pause and no call log, over the fake provider. */
export function fakeGateway(
  provider: FakeAiProvider,
  settings: { isModuleOn(name: 'ai'): boolean } = { isModuleOn: () => true },
): AiGateway {
  return {
    get enabled() {
      return provider.configured && settings.isModuleOn('ai');
    },
    get generationModel() {
      return provider.generationModel;
    },
    get embedModel() {
      return provider.embedModel;
    },
    pausedUntil: () => Promise.resolve(null),
    embed: async (_context, texts, task) =>
      (await provider.embed(texts, task)).value,
    generate: async (_context, prompt, _schema, validate) =>
      validate((await provider.generateJson(prompt)).value),
  } as Pick<
    AiGateway,
    | 'enabled'
    | 'generationModel'
    | 'embedModel'
    | 'pausedUntil'
    | 'embed'
    | 'generate'
  > as AiGateway;
}
