import { loadTicketKnowledge } from './knowledge-ticket-view';
import * as headlines from './knowledge-headline';

const entry = {
  id: 'e1',
  version: 4,
  parts: [
    {
      id: 'p1',
      name: 'Brake pad',
      quantity: 2,
      partNumber: null,
      estimatedUnitCost: null,
    },
  ],
};

describe('loadTicketKnowledge (spec 0044 AC-23, AC-24, AC-35)', () => {
  beforeEach(() => {
    jest.spyOn(headlines, 'loadUses').mockResolvedValue(new Map());
  });
  afterEach(() => jest.restoreAllMocks());

  const run = () =>
    loadTicketKnowledge(
      {
        knowledgeEntry: { findMany: jest.fn().mockResolvedValue([entry]) },
        knowledgeFeedback: {
          findMany: jest
            .fn()
            .mockResolvedValue([
              { entryId: 'e1', createdAt: new Date(0), note: 'Jack slipped' },
            ]),
        },
      } as never,
      {
        issues: [
          { id: 'i1', knowledgeEntryId: 'e1', knowledgeVersion: 3 },
          { id: 'i2', knowledgeEntryId: null, knowledgeVersion: null },
        ],
        addedLineIds: new Set(['p1']),
        costs: false,
        minUses: 5,
        minSamples: 3,
      },
    );

  it('carries versions, the Unsafe flag and part lines, without costs', async () => {
    const out = await run();
    expect([...out.keys()]).toEqual(['i1']);
    expect(out.get('i1')).toMatchObject({
      knowledgeVersion: 3,
      knowledgeLatestVersion: 4,
      knowledgeHeadline: { percent: null, label: 'Not enough uses yet' },
      knowledgeUnsafe: { note: 'Jack slipped' },
    });
    expect(out.get('i1')!.knowledgeParts[0]).toEqual({
      id: 'p1',
      name: 'Brake pad',
      quantity: 2,
      partNumber: null,
      alreadyAdded: true,
    });
  });
});
