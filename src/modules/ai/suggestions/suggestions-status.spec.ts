import { SuggestionsService } from './suggestions.service';

// Spec 0042 AC-3: GET /vrms/ai/status tells screens outside a ticket whether AI can run
function serviceWith(enabled: boolean, until: Date | null): SuggestionsService {
  const svc = Object.create(SuggestionsService.prototype) as SuggestionsService;
  Object.assign(svc, {
    ai: { enabled, pausedUntil: () => Promise.resolve(until) },
  });
  return svc;
}

describe('SuggestionsService.status', () => {
  it('is usable when AI is on and not paused', async () => {
    await expect(serviceWith(true, null).status()).resolves.toEqual({
      aiUsable: true,
      pausedUntil: null,
    });
  });

  it('is not usable while paused, and says until when', async () => {
    const until = new Date('2026-12-06T04:30:00Z');
    await expect(serviceWith(true, until).status()).resolves.toEqual({
      aiUsable: false,
      pausedUntil: until,
    });
  });

  it('is not usable when no provider is set up', async () => {
    await expect(serviceWith(false, null).status()).resolves.toEqual({
      aiUsable: false,
      pausedUntil: null,
    });
  });
});
