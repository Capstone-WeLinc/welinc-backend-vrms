import type { Prisma } from '@prisma/client';
import {
  offersOnCancel,
  offersOnLink,
  offersOnSettle,
  recordOffers,
} from './knowledge-offers';

type Where = { where: Record<string, unknown>; data: Record<string, unknown> };

function fakeTx(existing: { id: string; rank: number } | null = null) {
  const knowledgeOffer = {
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    findUnique: jest.fn().mockResolvedValue(existing),
    createMany: jest.fn().mockResolvedValue({ count: 1 }),
    update: jest.fn().mockResolvedValue({}),
  };
  const knowledgeEntry = {
    findMany: jest.fn().mockResolvedValue([{ id: 'e1', version: 3 }]),
  };
  return {
    tx: {
      knowledgeOffer,
      knowledgeEntry,
    } as unknown as Prisma.TransactionClient,
    knowledgeOffer,
  };
}

describe('offers (spec 0044 AC-38)', () => {
  it('creates a PENDING row stamped with the live version', async () => {
    const { tx, knowledgeOffer } = fakeTx();
    await recordOffers(
      tx,
      'i1',
      [
        {
          entryId: 'e1',
          rank: 2,
          source: 'WORD_SEARCH',
          surface: 'TICKET_PANEL',
        },
      ],
      'u1',
    );
    expect(knowledgeOffer.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ entryVersion: 3, rank: 2 })],
      skipDuplicates: true,
    });
  });

  it('keeps the best rank on a second showing and never touches the outcome', async () => {
    const { tx, knowledgeOffer } = fakeTx({ id: 'o1', rank: 3 });
    await recordOffers(
      tx,
      'i1',
      [{ entryId: 'e1', rank: 1, source: 'AI', surface: 'PHONE' }],
      null,
    );
    expect(knowledgeOffer.createMany).not.toHaveBeenCalled();
    expect(knowledgeOffer.update).toHaveBeenCalledWith({
      where: { id: 'o1' },
      data: { rank: 1 },
    });
  });

  it('a link picks its row and skips every other pending one', async () => {
    const { tx, knowledgeOffer } = fakeTx();
    await offersOnLink(tx, 'i1', 'e1', null);
    const calls = knowledgeOffer.updateMany.mock.calls as [Where][];
    expect(calls[0][0].data).toMatchObject({ outcome: 'PICKED' });
    expect(calls[1][0].data).toMatchObject({ outcome: 'SKIPPED' });
    expect(calls[1][0].where).toMatchObject({ entryId: { not: 'e1' } });
  });

  it('moving the link skips the old picked row; an unlink only does that', async () => {
    const { tx, knowledgeOffer } = fakeTx();
    await offersOnLink(tx, 'i1', null, 'e0');
    const calls = knowledgeOffer.updateMany.mock.calls as [Where][];
    expect(calls).toHaveLength(1);
    expect(calls[0][0].where).toMatchObject({
      entryId: 'e0',
      outcome: 'PICKED',
    });
    expect(calls[0][0].data).toMatchObject({ outcome: 'SKIPPED' });
  });

  it('a cancel voids only pending rows', async () => {
    const { tx, knowledgeOffer } = fakeTx();
    await offersOnCancel(tx, 't1');
    const [[arg]] = knowledgeOffer.updateMany.mock.calls as [Where][];
    expect(arg.where).toMatchObject({ outcome: 'PENDING' });
    expect(arg.data).toMatchObject({ outcome: 'VOID' });
  });
});

describe('offersOnSettle (spec 0044 AC-38)', () => {
  it('settles each linked issue as a link', async () => {
    const { tx, knowledgeOffer } = fakeTx();
    await offersOnSettle(tx, [{ id: 'i1', knowledgeEntryId: 'e1' }]);
    const calls = knowledgeOffer.updateMany.mock.calls as unknown as [Where][];
    expect(calls.map(([c]) => c.data.outcome)).toEqual(['PICKED', 'SKIPPED']);
    expect(calls[1][0].where).toMatchObject({
      repairIssueId: 'i1',
      entryId: { not: 'e1' },
      outcome: 'PENDING',
    });
  });
});
