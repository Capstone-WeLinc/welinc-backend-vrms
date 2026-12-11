import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { FindRepairsQueryDto } from './dto/find-repairs-query.dto';
import { HistoryQueryDto } from './dto/history-query.dto';
import { repairSortOrder } from './repair-sort';

function problems(
  cls: typeof FindRepairsQueryDto | typeof HistoryQueryDto,
  query: Record<string, unknown>,
) {
  return validateSync(plainToInstance(cls, query), { whitelist: true }).map(
    (e) => e.property,
  );
}

describe('repairSortOrder', () => {
  it('ends every order on id, so paging is stable', () => {
    for (const sort of ['opened', 'due', 'priority'] as const)
      for (const dir of ['asc', 'desc'] as const) {
        const order = repairSortOrder(sort, dir);
        expect(order[order.length - 1]).toEqual({ id: dir });
      }
  });

  it('puts an empty due date last in both directions', () => {
    expect(repairSortOrder('due', 'asc')[0]).toEqual({
      dueAt: { sort: 'asc', nulls: 'last' },
    });
    expect(repairSortOrder('due', 'desc')[0]).toEqual({
      dueAt: { sort: 'desc', nulls: 'last' },
    });
  });

  it('defaults opened to oldest first, due to soonest first and priority to highest first', () => {
    expect(repairSortOrder('opened')[0]).toEqual({ createdAt: 'asc' });
    expect(repairSortOrder('due')[0]).toEqual({
      dueAt: { sort: 'asc', nulls: 'last' },
    });
    expect(repairSortOrder('priority')).toEqual([
      { priority: 'desc' },
      { createdAt: 'asc' },
      { id: 'desc' },
    ]);
  });
});

describe('FindRepairsQueryDto sort and dir', () => {
  it.each(['opened', 'due', 'priority'])('accepts sort=%s', (sort) => {
    expect(problems(FindRepairsQueryDto, { sort, dir: 'desc' })).toEqual([]);
  });

  it('rejects an unknown sort or dir (400)', () => {
    expect(problems(FindRepairsQueryDto, { sort: 'plate' })).toEqual(['sort']);
    expect(problems(FindRepairsQueryDto, { sort: 'due', dir: 'up' })).toEqual([
      'dir',
    ]);
  });
});

describe('HistoryQueryDto mechanic', () => {
  it('accepts mechanic=me and nothing else', () => {
    expect(problems(HistoryQueryDto, { mechanic: 'me' })).toEqual([]);
    expect(
      problems(HistoryQueryDto, {
        mechanic: '00000000-0000-4000-8000-000000000001',
      }),
    ).toEqual(['mechanic']);
  });
});
