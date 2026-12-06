/** The one ai_provider_state row and the ai_calls rows, in memory. */
export function fakeAiDb() {
  const state = {
    id: 1,
    consecutiveFailures: 0,
    pausedUntil: null as Date | null,
    trialUntil: null as Date | null,
    lastFailureAt: null as Date | null,
  };
  const calls: Record<string, unknown>[] = [];
  const db = {
    aiProviderState: {
      findUnique: () => Promise.resolve({ ...state }),
      findUniqueOrThrow: () => Promise.resolve({ ...state }),
      update: ({ data }: { data: Partial<typeof state> }) => {
        Object.assign(state, data);
        return Promise.resolve(state);
      },
      // The where clause only narrows which writes matter; applying them is the same
      updateMany: ({ data }: { data: Partial<typeof state> }) => {
        Object.assign(state, data);
        return Promise.resolve({ count: 1 });
      },
    },
    aiCall: {
      create: ({ data }: { data: Record<string, unknown> }) => {
        calls.push(data);
        return Promise.resolve(data);
      },
    },
    $queryRaw: () => Promise.resolve([]),
    // Transactions run one at a time, as the row lock makes them
    $transaction: <R>(work: (tx: unknown) => Promise<R>): Promise<R> => {
      const next = queue.then(() => work(db));
      queue = next.catch(() => undefined);
      return next;
    },
  };
  let queue: Promise<unknown> = Promise.resolve();
  return { db, state, calls };
}
