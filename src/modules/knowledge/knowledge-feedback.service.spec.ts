import { BadRequestException, NotFoundException } from '@nestjs/common';
import { KnowledgeFeedbackService } from './knowledge-feedback.service';
import type { JwtUser } from './knowledge-actor';
import type { AppAbility } from '../../auth/permissions/ability.factory';

const user = {
  sub: 'u1',
  email: 'a@welinc.com',
  name: 'Ana Cruz',
  roles: [],
  system: 'vrms',
} as unknown as JwtUser;
const ability = { can: () => true } as unknown as AppAbility;

function setup(open: { id: string } | null = null) {
  const knowledgeFeedback: Record<string, jest.Mock> = {
    findFirst: jest.fn().mockResolvedValue(open),
    create: jest.fn().mockResolvedValue({ id: 'f1' }),
    update: jest.fn().mockResolvedValue({ id: open?.id }),
  };
  const prisma = {
    knowledgeEntry: {
      findUnique: jest.fn().mockResolvedValue({ id: 'e1', version: 4 }),
    },
    knowledgeFeedback,
    repairIssue: { count: jest.fn().mockResolvedValue(0) },
  };
  const service = new KnowledgeFeedbackService(
    prisma as never,
    { notify: jest.fn() } as never,
  );
  return { service, knowledgeFeedback, repairIssue: prisma.repairIssue };
}

describe('KnowledgeFeedbackService (spec 0044 AC-31, AC-33)', () => {
  it('needs a note for Other', async () => {
    const { service } = setup();
    await expect(
      service.create(
        { entryId: 'e1', kind: 'FLAG', reason: 'OTHER' },
        user,
        ability,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses Unsafe as a Not followed reason', async () => {
    const { service } = setup();
    await expect(
      service.create(
        {
          entryId: 'e1',
          kind: 'NOT_FOLLOWED',
          reason: 'UNSAFE',
          issueId: 'i1',
        },
        user,
        ability,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('answers 404 to a flag on an issue that does not exist', async () => {
    const { service, knowledgeFeedback } = setup();
    await expect(
      service.create(
        {
          entryId: 'e1',
          kind: 'FLAG',
          reason: 'WRONG_PARTS',
          issueId: '00000000-0000-4000-8000-000000000999',
        },
        user,
        ability,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(knowledgeFeedback.create).not.toHaveBeenCalled();
  });

  it('a second flag by the same person updates the open one', async () => {
    const { service, knowledgeFeedback } = setup({ id: 'f0' });
    await service.create(
      { entryId: 'e1', kind: 'FLAG', reason: 'WRONG_PARTS' },
      user,
      ability,
    );
    expect(knowledgeFeedback.create).not.toHaveBeenCalled();
    expect(knowledgeFeedback.update).toHaveBeenCalledWith({
      where: { id: 'f0' },
      data: expect.objectContaining({
        reason: 'WRONG_PARTS',
        entryVersion: 4,
      }) as unknown,
    });
  });

  it('a first flag creates a row stamped with the live version', async () => {
    const { service, knowledgeFeedback } = setup();
    await service.create(
      {
        entryId: 'e1',
        kind: 'FLAG',
        reason: 'UNSAFE',
        note: 'Brake line leaks',
      },
      user,
      ability,
    );
    expect(knowledgeFeedback.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        kind: 'FLAG',
        reason: 'UNSAFE',
        entryVersion: 4,
        createdById: 'u1',
      }) as unknown,
    });
  });
});

describe('clearing a flag (spec 0044 AC-32)', () => {
  it('refuses anything but an Unsafe flag', async () => {
    const { service, knowledgeFeedback } = setup();
    knowledgeFeedback.findUnique = jest.fn().mockResolvedValue({
      kind: 'FLAG',
      reason: 'OTHER',
      handledAt: null,
    });
    await expect(
      service.clear('f1', { note: 'checked' }, user, ability),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(knowledgeFeedback.update).not.toHaveBeenCalled();
  });
});
