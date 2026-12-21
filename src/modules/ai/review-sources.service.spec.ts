import type { SettingsService } from '../../settings/settings.service';
import type { PrismaService } from '../../shared/prisma.service';
import {
  buildAbility,
  type AppAbility,
} from '../../auth/permissions/ability.factory';
import { KnowledgeReviewRegistry } from '../knowledge/knowledge-review';
import { AiReviewSources } from './review-sources.service';

// covers: spec 0042 AC-20, AC-27 (the To review types)
describe('AI To review sources', () => {
  let on = true;
  const at = new Date('2026-12-01T00:00:00Z');
  const prisma = {
    aiIssueSuggestion: {
      findMany: () =>
        Promise.resolve([
          {
            id: 's1',
            kind: 'AI_GUESS',
            notes: [],
            guess: { parts: [{ partName: 'Fuse', estCostPhp: 50 }] },
            knowledgeEntryId: null,
            knowledgeEntry: null,
            repairIssue: { id: 'i1', description: 'dash flickers' },
            repairTicket: { id: 't1', repairNumber: 'REP-1' },
            flags: [{ reason: 'UNSAFE', createdAt: at }],
          },
        ]),
    },
    // The limited caller reads no ticket here
    repairTicket: { findMany: () => Promise.resolve([]) },
    aiDraft: {
      findMany: () =>
        Promise.resolve([
          {
            knowledgeEntryId: 'e1',
            sourceIssueIds: ['a', 'b'],
            totalWithNotes: 2,
            createdAt: at,
            entry: { name: 'Squeal' },
          },
        ]),
    },
  };
  const registry = new KnowledgeReviewRegistry();
  new AiReviewSources(
    prisma as unknown as PrismaService,
    { isModuleOn: () => on } as unknown as SettingsService,
    registry,
  ).onModuleInit();
  let ability: AppAbility | undefined;
  const rows = async (type: string) =>
    registry
      .all()
      .find((s) => s.type === type)!
      .rows(ability);

  it('registers both types and marks an Unsafe flag, without costs', async () => {
    on = true;
    const [flag] = await rows('AI_FLAGS');
    expect(flag).toMatchObject({ key: 's1', unsafe: true, count: 1 });
    expect(flag.payload).toMatchObject({
      guess: { parts: [{ partName: 'Fuse', estCostPhp: null }] },
    });
    expect(await rows('AI_DRAFTS')).toMatchObject([
      { entryId: 'e1', reason: 'Drafted with AI from 2 issues' },
    ]);
  });

  it('keeps a flag on a ticket the caller may not read, without the ticket (spec 0046, AC-24)', async () => {
    on = true;
    ability = buildAbility(
      '00000000-0000-4000-8000-000000000001',
      new Set(['ticket.view_all']),
      ['00000000-0000-4000-8000-0000000000a1'],
    );
    const [flag] = await rows('AI_FLAGS');
    ability = undefined;
    expect(flag).toMatchObject({
      key: 's1',
      count: 1,
      reason: 'Flagged on a ticket of another garage',
      payload: { ticketId: null, repairNumber: null, issueText: null },
    });
    expect(JSON.stringify(flag)).not.toContain('REP-1');
    expect(JSON.stringify(flag)).not.toContain('dash flickers');
  });

  it('is empty while the AI module is off', async () => {
    on = false;
    expect(await rows('AI_FLAGS')).toEqual([]);
    expect(await rows('AI_DRAFTS')).toEqual([]);
  });
});
