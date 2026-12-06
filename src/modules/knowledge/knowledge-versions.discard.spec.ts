import { ForbiddenException } from '@nestjs/common';
import { KnowledgeVersionsService } from './knowledge-versions.service';
import type { JwtUser } from './knowledge-actor';
import type { AppAbility } from '../../auth/permissions/ability.factory';

const author = { sub: 'u1', email: 'a@welinc.com' } as unknown as JwtUser;
const other = { sub: 'u2', email: 'b@welinc.com' } as unknown as JwtUser;
const editorOnly = { can: () => false } as unknown as AppAbility;
const publisher = { can: () => true } as unknown as AppAbility;

function setup() {
  const knowledgeEntryDraft = {
    findUnique: jest.fn().mockResolvedValue({ updatedById: 'u1' }),
    deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const Service = KnowledgeVersionsService as unknown as new (
    ...args: unknown[]
  ) => KnowledgeVersionsService;
  return {
    service: new Service({ knowledgeEntryDraft }),
    knowledgeEntryDraft,
  };
}

describe('discardDraft (spec 0044: publisher or the draft author)', () => {
  it('lets the author discard without the publish right', async () => {
    const { service, knowledgeEntryDraft } = setup();
    await service.discardDraft('e1', author, editorOnly);
    expect(knowledgeEntryDraft.deleteMany).toHaveBeenCalled();
  });

  it('refuses another editor', async () => {
    const { service, knowledgeEntryDraft } = setup();
    await expect(
      service.discardDraft('e1', other, editorOnly),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(knowledgeEntryDraft.deleteMany).not.toHaveBeenCalled();
  });

  it('lets a publisher discard anyone’s draft', async () => {
    const { service, knowledgeEntryDraft } = setup();
    await service.discardDraft('e1', other, publisher);
    expect(knowledgeEntryDraft.deleteMany).toHaveBeenCalled();
  });
});
