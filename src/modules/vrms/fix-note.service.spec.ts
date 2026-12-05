import { ConflictException, NotFoundException } from '@nestjs/common';
import { RepairStatus } from '@prisma/client';
import { UserRole } from '../../auth/built-in-roles.testing';
import { defaultAbility } from '../../auth/permissions/permissions.fake';
import { PrismaService } from '../../shared/prisma.service';
import { noteHash } from '../ai/tidy/tidy-rules';
import { FixNoteService } from './fix-note.service';

// Spec 0042, AC-22: the verifier's pick on a fix note, with one FIX_NOTE_CHECKED row

const TICKET = '00000000-0000-4000-8000-0000000000aa';
const ISSUE = '00000000-0000-4000-8000-0000000000bb';
const LOADED = new Date('2026-11-01T01:00:00.000Z');
const chief = {
  sub: '00000000-0000-4000-8000-000000000003',
  email: 'chief@welinc.com',
  name: 'Ramon Cruz',
  roles: [{ role: UserRole.CHIEF_MECHANIC, system: 'VRMS' }],
  system: 'VRMS',
};

function setup(
  issue: Record<string, unknown> = {},
  status: RepairStatus = RepairStatus.FOR_VERIFICATION,
) {
  const row = {
    id: ISSUE,
    repairTicketId: TICKET,
    resolutionNote: ' swapped fuse 15 ',
    fixNoteTidy: 'Replaced fuse 15.',
    fixNoteTidyHash: noteHash('swapped fuse 15'),
    fixNoteTidyState: 'READY',
    fixNoteChecked: null,
    fixNoteCheckedById: null,
    fixNoteCheckedByName: null,
    fixNoteCheckedAt: null,
    ...issue,
  };
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    repairTicket: {
      findFirst: jest.fn().mockResolvedValue({
        id: TICKET,
        repairStatus: status,
        updatedAt: LOADED,
        assignments: [],
      }),
      update: jest.fn().mockResolvedValue({}),
    },
    repairIssue: {
      findFirst: jest.fn().mockResolvedValue(row),
      update: jest.fn(({ data }: { data: object }) =>
        Promise.resolve({ ...row, ...data }),
      ),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    $transaction: jest.fn((run: (client: typeof tx) => unknown) => run(tx)),
  };
  return {
    tx,
    service: new FixNoteService(prisma as unknown as PrismaService),
    ability: defaultAbility(chief),
  };
}

const choose = (
  s: ReturnType<typeof setup>,
  dto: { choice: 'USE' | 'EDIT' | 'ORIGINAL'; text?: string },
) => s.service.choose(TICKET, ISSUE, dto, chief, s.ability);

describe('FixNoteService.choose', () => {
  it('uses the tidy and writes one FIX_NOTE_CHECKED row, leaving updatedAt as stored', async () => {
    const s = setup();
    const view = await choose(s, { choice: 'USE' });
    expect(view.fixNote).toMatchObject({
      checked: 'Replaced fuse 15.',
      tidyState: 'USED',
      checkedBy: { id: chief.sub, name: 'Ramon Cruz' },
    });
    expect(s.tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(
      (
        s.tx.auditLog.create.mock.calls as { data: { action: string } }[][]
      )[0][0].data.action,
    ).toBe('FIX_NOTE_CHECKED');
    expect(
      (
        s.tx.repairTicket.update.mock.calls as { data: { updatedAt: Date } }[][]
      )[0][0].data.updatedAt,
    ).toBe(LOADED);
  });

  it('keeps the original trimmed, or the edited text', async () => {
    expect(
      (await choose(setup(), { choice: 'ORIGINAL' })).fixNote,
    ).toMatchObject({ checked: 'swapped fuse 15', tidyState: 'ORIGINAL_KEPT' });
    expect(
      (await choose(setup(), { choice: 'EDIT', text: 'Fuse 15 swapped.' }))
        .fixNote,
    ).toMatchObject({ checked: 'Fuse 15 swapped.', tidyState: 'EDITED' });
  });

  it('refuses Use with no tidy for the current note', async () => {
    const stale = setup({ fixNoteTidyHash: noteHash('older note') });
    await expect(choose(stale, { choice: 'USE' })).rejects.toMatchObject({
      response: { code: 'NO_TIDY' },
    });
    const none = setup({ fixNoteTidy: null });
    await expect(choose(none, { choice: 'USE' })).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('allows Use again after a pick, whatever the state', async () => {
    const s = setup({ fixNoteTidyState: 'ORIGINAL_KEPT' });
    expect((await choose(s, { choice: 'USE' })).fixNote.tidyState).toBe('USED');
  });

  it('answers FIX_NOTE_NOT_READY outside For verification and Closed, or without a note', async () => {
    await expect(
      choose(setup({}, RepairStatus.IN_PROGRESS), { choice: 'ORIGINAL' }),
    ).rejects.toMatchObject({ response: { code: 'FIX_NOTE_NOT_READY' } });
    await expect(
      choose(setup({ resolutionNote: null }), { choice: 'ORIGINAL' }),
    ).rejects.toMatchObject({ response: { code: 'FIX_NOTE_NOT_READY' } });
    expect(
      (await choose(setup({}, RepairStatus.CLOSED), { choice: 'ORIGINAL' }))
        .fixNote.tidyState,
    ).toBe('ORIGINAL_KEPT');
  });

  it('answers 404 for an unreadable ticket', async () => {
    const s = setup();
    s.tx.repairTicket.findFirst.mockResolvedValue(null);
    await expect(choose(s, { choice: 'USE' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
