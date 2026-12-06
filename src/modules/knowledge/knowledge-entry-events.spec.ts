import { KnowledgeEntryEvents } from './knowledge-entry-events';

// covers: spec 0042 AC-6 (a guide change re-suggests open tickets built on it)
describe('KnowledgeEntryEvents', () => {
  it('tells every listener the entry and the open transaction', async () => {
    const events = new KnowledgeEntryEvents();
    const seen: unknown[][] = [];
    events.onChanged((id, tx) => {
      seen.push([id, tx]);
      return Promise.resolve();
    });
    const tx = {} as never;
    await events.changed('e1', tx);
    expect(seen).toEqual([['e1', tx]]);
  });

  it('does nothing with no listener', async () => {
    await expect(
      new KnowledgeEntryEvents().changed('e1', {} as never),
    ).resolves.toBeUndefined();
  });
});
