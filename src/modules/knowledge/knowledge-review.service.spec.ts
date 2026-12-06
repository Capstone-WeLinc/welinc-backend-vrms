import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { KnowledgeReviewService } from './knowledge-review.service';
import * as review from './knowledge-ticket-changes';
import type { JwtUser } from './knowledge-actor';
import type { AppAbility } from '../../auth/permissions/ability.factory';

const user = { sub: 'u1', email: 'a@welinc.com' } as unknown as JwtUser;
const Service = KnowledgeReviewService as unknown as new (
  ...args: unknown[]
) => KnowledgeReviewService;
const group = { kind: 'ADDED', textKey: 'bleed', label: 'Bleed' };
const dto = {
  entryId: 'e1',
  kind: 'ADDED' as const,
  textKey: 'bleed',
  decision: 'IGNORED' as const,
};

describe('review actions (spec 0044 AC-28, AC-29)', () => {
  afterEach(() => jest.restoreAllMocks());

  const groups = (decided: string[]) =>
    jest.spyOn(review, 'openChangeGroups').mockResolvedValue({
      all: [group],
      open: [],
      decided: new Set(decided),
    } as never);

  it('refuses Mark reviewed without the publish right', async () => {
    const $transaction = jest.fn();
    const service = new Service({ $transaction });
    await expect(
      service.markReviewed('e1', { lastUpdatedAt: '' }, user, {
        can: () => false,
      } as unknown as AppAbility),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect($transaction).not.toHaveBeenCalled();
  });

  it('answers 404 for a change no ticket carries', async () => {
    groups([]);
    await expect(
      new Service({}).decide({ ...dto, textKey: 'gone' }, user),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('answers 409 for a change already decided', async () => {
    groups(['e1|ADDED|bleed']);
    await expect(new Service({}).decide(dto, user)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });
});
