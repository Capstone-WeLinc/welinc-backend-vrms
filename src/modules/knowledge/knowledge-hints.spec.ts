import type { PrismaService } from '../../shared/prisma.service';
import { GROUP_CACHE_MS, loadKnowledgeHints } from './knowledge-hints';

// Spec 0035, AC-37

const at = new Date('2026-11-01T00:00:00Z');

function setup(open: unknown[] = []) {
  // One run reads the candidates, then the similar pairs: a, b and c alike, d alone
  const candidates = ['a', 'b', 'c', 'd'].map((id) => ({
    id,
    created_at: at,
  }));
  const $queryRaw = jest.fn((sql: { strings: string[] }) =>
    Promise.resolve(
      sql.strings.join('').includes('similarity')
        ? [
            { a: 'a', b: 'b' },
            { a: 'b', b: 'c' },
          ]
        : candidates,
    ),
  );
  const findMany = jest.fn().mockResolvedValue(open);
  const prisma = {
    $queryRaw,
    knowledgeSuggestion: { findMany },
  } as unknown as PrismaService;
  return { prisma, $queryRaw, findMany };
}

const unlinked = (id: string) => ({ id, knowledgeEntryId: null });
const linked = { id: 'l', knowledgeEntryId: 'entry' };

describe('loadKnowledgeHints', () => {
  afterEach(() => jest.useRealTimers());

  it('counts the group an unlinked issue is in, 0 for a linked or unlisted one', async () => {
    const { prisma } = setup();
    const hints = await loadKnowledgeHints(
      prisma,
      [unlinked('a'), unlinked('d'), unlinked('gone'), linked],
      3,
    );
    expect(hints.get('a')).toMatchObject({
      recurringCount: 3,
      recurring: true,
    });
    expect(hints.get('d')).toMatchObject({
      recurringCount: 1,
      recurring: false,
    });
    expect(hints.get('gone')?.recurringCount).toBe(0);
    expect(hints.get('l')).toEqual({
      recurringCount: 0,
      recurring: false,
      suggestionOpen: false,
    });
  });

  it('marks an open suggestion on the issue, or a change open on its entry', async () => {
    const { prisma } = setup([
      { kind: 'NEW_ENTRY', entryId: null, repairIssueId: 'a' },
      { kind: 'CHANGE', entryId: 'entry', repairIssueId: null },
    ]);
    const hints = await loadKnowledgeHints(
      prisma,
      [unlinked('a'), unlinked('b'), linked],
      3,
    );
    expect(['a', 'b', 'l'].map((id) => hints.get(id)?.suggestionOpen)).toEqual([
      true,
      false,
      true,
    ]);
  });

  it('keeps the grouping for 5 minutes and reads suggestions every time', async () => {
    jest.useFakeTimers({ now: at });
    const { prisma, $queryRaw, findMany } = setup();
    await loadKnowledgeHints(prisma, [unlinked('a')], 3);
    jest.advanceTimersByTime(GROUP_CACHE_MS - 1);
    await loadKnowledgeHints(prisma, [unlinked('b')], 3);
    expect($queryRaw).toHaveBeenCalledTimes(2);
    expect(findMany).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(1);
    await loadKnowledgeHints(prisma, [unlinked('a')], 3);
    expect($queryRaw).toHaveBeenCalledTimes(4);
  });

  it('does not keep a failed grouping run', async () => {
    const { prisma, $queryRaw } = setup();
    $queryRaw.mockRejectedValueOnce(new Error('down'));
    await expect(
      loadKnowledgeHints(prisma, [unlinked('a')], 3),
    ).rejects.toThrow('down');
    const hints = await loadKnowledgeHints(prisma, [unlinked('a')], 3);
    expect(hints.get('a')?.recurringCount).toBe(3);
  });
});
