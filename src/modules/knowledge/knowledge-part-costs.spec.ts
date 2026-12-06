import type { Prisma } from '@prisma/client';
import { loadUsualUnitCosts } from './knowledge-part-costs';

const db = (rows: Array<{ id: string; median: number; samples: number }>) =>
  ({
    $queryRaw: jest.fn().mockResolvedValue(rows),
  }) as unknown as Prisma.TransactionClient;

describe('loadUsualUnitCosts (spec 0044 AC-23)', () => {
  const lines = [
    { id: 'a', estimatedUnitCost: 900 },
    { id: 'b', estimatedUnitCost: null },
  ];

  it('uses the median once enough samples exist', async () => {
    const out = await loadUsualUnitCosts(
      db([{ id: 'a', median: 1250.456, samples: 5 }]),
      lines,
      5,
    );
    expect(out.get('a')).toBe(1250.46);
  });

  it('falls back to the estimate below the sample count, and to none without one', async () => {
    const out = await loadUsualUnitCosts(
      db([{ id: 'a', median: 1250, samples: 2 }]),
      lines,
      5,
    );
    expect(out.get('a')).toBe(900);
    expect(out.get('b')).toBeNull();
  });
});
