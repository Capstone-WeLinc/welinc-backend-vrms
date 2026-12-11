import type { Prisma } from '@prisma/client';

/*
  The repair list's header sort: In for (opened), Due and Priority. Every order ends on `id`, so
  it is total and page/limit paging never repeats or skips a row, whatever the sort.
*/

export const REPAIR_SORTS = ['opened', 'due', 'priority'] as const;
export type RepairSort = (typeof REPAIR_SORTS)[number];

export const SORT_DIRS = ['asc', 'desc'] as const;
export type SortDir = (typeof SORT_DIRS)[number];

/** Opened: oldest first. Due: soonest first. Priority: highest first. */
const DEFAULT_DIR: Record<RepairSort, SortDir> = {
  opened: 'asc',
  due: 'asc',
  priority: 'desc',
};

/**
 * The orderBy for a sorted list. An empty due date sorts last in both directions. Priority
 * relies on the enum's declared order (LOW < MEDIUM < HIGH < CRITICAL), and a level's tickets
 * show oldest first.
 */
export function repairSortOrder(
  sort: RepairSort,
  dir: SortDir = DEFAULT_DIR[sort],
): Prisma.RepairTicketOrderByWithRelationInput[] {
  switch (sort) {
    case 'opened':
      return [{ createdAt: dir }, { id: dir }];
    case 'due':
      return [{ dueAt: { sort: dir, nulls: 'last' } }, { id: dir }];
    case 'priority':
      return [{ priority: dir }, { createdAt: 'asc' }, { id: dir }];
  }
}
