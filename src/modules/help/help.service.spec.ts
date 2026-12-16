import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BadRequestException } from '@nestjs/common';
import type { PrismaService } from '../../shared/prisma.service';
import { HelpService, parseHelpChange } from './help.service';

// covers: spec 0054 AC-11, AC-12 and AC-14 (the upsert's own race and no op rules run against
// PostgreSQL in help.db.spec.ts)

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(BadRequestException);
    return ((error as BadRequestException).getResponse() as { code: string })
      .code;
  }
  return undefined;
}

describe('parseHelpChange (AC-12)', () => {
  it('takes exactly one action', () => {
    expect(parseHelpChange({ dismissWelcome: true })).toEqual({
      kind: 'dismiss',
    });
    expect(parseHelpChange({ stepDone: 'ticket' })).toEqual({
      kind: 'step',
      id: 'ticket',
    });
    expect(parseHelpChange({ tipSeen: 'history' })).toEqual({
      kind: 'tip',
      id: 'history',
    });
  });

  it('answers 400 for no action or two', () => {
    expect(codeOf(() => parseHelpChange({}))).toBe('ONE_HELP_CHANGE');
    expect(
      codeOf(() =>
        parseHelpChange({ dismissWelcome: true, stepDone: 'ticket' }),
      ),
    ).toBe('ONE_HELP_CHANGE');
  });

  it('answers 400 UNKNOWN_HELP_ID for an id not in the lists', () => {
    expect(codeOf(() => parseHelpChange({ stepDone: 'settings' }))).toBe(
      'UNKNOWN_HELP_ID',
    );
    // a tip id is not a step id, and the other way round
    expect(codeOf(() => parseHelpChange({ stepDone: 'history' }))).toBe(
      'UNKNOWN_HELP_ID',
    );
    expect(codeOf(() => parseHelpChange({ tipSeen: 'users' }))).toBe(
      'UNKNOWN_HELP_ID',
    );
  });
});

describe('HelpService', () => {
  const me = '11111111-1111-4111-8111-111111111111';

  function service(row: unknown) {
    const prisma = {
      helpProgress: { findUnique: jest.fn().mockResolvedValue(row) },
      $queryRaw: jest.fn().mockResolvedValue([row]),
    };
    return {
      prisma,
      help: new HelpService(prisma as unknown as PrismaService),
    };
  }

  it('answers empty for a person with no row (AC-11)', async () => {
    const { help, prisma } = service(null);
    await expect(help.view(me)).resolves.toEqual({
      welcomeDismissedAt: null,
      stepsDone: [],
      tipsSeen: [],
    });
    expect(prisma.helpProgress.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { authUserId: me } }),
    );
  });

  it('answers the stored row with the date as ISO text', async () => {
    const at = new Date('2026-12-16T01:00:00.000Z');
    const { help } = service({
      welcomeDismissedAt: at,
      stepsDone: ['repairs'],
      tipsSeen: [],
    });
    await expect(help.view(me)).resolves.toEqual({
      welcomeDismissedAt: at.toISOString(),
      stepsDone: ['repairs'],
      tipsSeen: [],
    });
  });

  it('writes nothing when the body is refused', async () => {
    const { help, prisma } = service(null);
    await expect(help.change(me, { stepDone: 'nope' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('upserts only the caller row, in one statement', async () => {
    const { help, prisma } = service({
      welcomeDismissedAt: null,
      stepsDone: ['ticket'],
      tipsSeen: [],
    });
    await expect(help.change(me, { stepDone: 'ticket' })).resolves.toEqual({
      welcomeDismissedAt: null,
      stepsDone: ['ticket'],
      tipsSeen: [],
    });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const values = (prisma.$queryRaw.mock.calls[0] as unknown[]).slice(1);
    expect(values[0]).toBe(me);
    expect(values).toContain('ticket');
  });
});

describe('seed (AC-14)', () => {
  it('empties help_progress', () => {
    const seed = readFileSync(
      join(__dirname, '../../../prisma/seed.ts'),
      'utf8',
    );
    expect(seed).toContain('prisma.helpProgress.deleteMany({})');
  });
});
