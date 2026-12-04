import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { IssueReviewMark, RepairStatus } from '@prisma/client';
import { UserRole } from '../../auth/built-in-roles.testing';
import { defaultAbility } from '../../auth/permissions/permissions.fake';
import { PrismaService } from '../../shared/prisma.service';
import { IssueReviewsService } from './issue-reviews.service';

// Spec 0035 child 0002, AC-43: one issue's mark, saved under the ticket row lock, with one
// ISSUE_REVIEWED row on a change and the ticket's updatedAt left as stored.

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
const mechanic = {
  sub: '00000000-0000-4000-8000-000000000004',
  email: 'mech@welinc.com',
  name: 'Juan Dela Cruz',
  roles: [{ role: UserRole.MECHANIC, system: 'VRMS' }],
  system: 'VRMS',
};

const unmarked = {
  reviewMark: null,
  reviewNote: null,
  reviewedByUserId: null,
  reviewedByName: null,
  reviewedAt: null,
};

function setup(
  opts: {
    status?: RepairStatus;
    crew?: string;
    issue?: Record<string, unknown> | null;
    ticket?: null;
  } = {},
) {
  const issue =
    opts.issue === null
      ? null
      : { id: ISSUE, repairTicketId: TICKET, ...unmarked, ...opts.issue };
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    repairTicket: {
      findUnique: jest.fn().mockResolvedValue(
        opts.ticket === null
          ? null
          : {
              id: TICKET,
              repairNumber: 'RPR-1',
              repairStatus: opts.status ?? RepairStatus.FOR_VERIFICATION,
              updatedAt: LOADED,
              assignments: opts.crew
                ? [{ mechanic: { authUserId: opts.crew } }]
                : [],
            },
      ),
      update: jest.fn().mockResolvedValue({}),
    },
    repairIssue: {
      findFirst: jest.fn().mockResolvedValue(issue),
      update: jest.fn(({ data }: { data: object }) =>
        Promise.resolve({ ...issue, ...data }),
      ),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    $transaction: jest.fn((run: (client: typeof tx) => unknown) => run(tx)),
  };
  return {
    tx,
    service: new IssueReviewsService(prisma as unknown as PrismaService),
  };
}

const body = (
  mark: IssueReviewMark | null,
  note?: string,
  lastUpdatedAt = LOADED.toISOString(),
) => ({ mark, note, lastUpdatedAt });

describe('IssueReviewsService.review (spec 0035 child 0002, AC-43)', () => {
  it('marks Not fixed with a note, one ISSUE_REVIEWED row, lastActivityAt moved and updatedAt kept', async () => {
    const { tx, service } = setup();
    const result = await service.review(
      TICKET,
      ISSUE,
      body(IssueReviewMark.NOT_FIXED, '  Brakes still pull left  '),
      chief,
      defaultAbility(chief),
    );

    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    const [{ data }] = tx.repairIssue.update.mock.calls[0] as [
      { data: Record<string, unknown> },
    ];
    expect(data).toMatchObject({
      reviewMark: 'NOT_FIXED',
      reviewNote: 'Brakes still pull left',
      reviewedByUserId: chief.sub,
      reviewedByName: 'Ramon Cruz',
    });
    const [{ data: row }] = tx.auditLog.create.mock.calls[0] as [
      { data: Record<string, unknown> },
    ];
    expect(row).toMatchObject({
      repairTicketId: TICKET,
      action: 'ISSUE_REVIEWED',
      actorUserId: chief.sub,
      changes: [
        { field: 'reviewMark', before: null, after: 'NOT_FIXED' },
        { field: 'reviewNote', before: null, after: 'Brakes still pull left' },
        { field: 'issueId', before: null, after: ISSUE },
      ],
    });
    expect(tx.repairTicket.update).toHaveBeenCalledWith({
      where: { id: TICKET },
      data: { lastActivityAt: row.createdAt, updatedAt: LOADED },
    });
    expect(result).toEqual({
      issueId: ISSUE,
      review: {
        mark: 'NOT_FIXED',
        note: 'Brakes still pull left',
        by: { id: chief.sub, name: 'Ramon Cruz' },
        at: data.reviewedAt,
      },
      updatedAt: LOADED.toISOString(),
    });
  });

  it('clears a mark (null) with its note, logged as cleared', async () => {
    const { tx, service } = setup({
      issue: {
        reviewMark: 'GOOD',
        reviewNote: 'ok',
        reviewedByUserId: chief.sub,
        reviewedByName: 'Ramon Cruz',
        reviewedAt: LOADED,
      },
    });
    const result = await service.review(
      TICKET,
      ISSUE,
      body(null, 'ignored'),
      chief,
      defaultAbility(chief),
    );
    const [{ data }] = tx.repairIssue.update.mock.calls[0] as [
      { data: Record<string, unknown> },
    ];
    expect(data).toEqual(unmarked);
    const [{ data: row }] = tx.auditLog.create.mock.calls[0] as [
      { data: { changes: unknown[] } },
    ];
    expect(row.changes).toEqual([
      { field: 'reviewMark', before: 'GOOD', after: null },
      { field: 'reviewNote', before: 'ok', after: null },
      { field: 'issueId', before: null, after: ISSUE },
    ]);
    expect(result.review).toBeNull();
  });

  it('writes nothing when the mark and note are the same', async () => {
    const { tx, service } = setup({
      issue: { reviewMark: 'GOOD', reviewNote: null, reviewedAt: LOADED },
    });
    const result = await service.review(
      TICKET,
      ISSUE,
      body(IssueReviewMark.GOOD),
      chief,
      defaultAbility(chief),
    );
    expect(tx.repairIssue.update).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(tx.repairTicket.update).not.toHaveBeenCalled();
    expect(result.review).toMatchObject({ mark: 'GOOD' });
  });

  it('refuses a mechanic (no verify) and the crew themselves with 403', async () => {
    await expect(
      setup().service.review(
        TICKET,
        ISSUE,
        body('GOOD'),
        mechanic,
        defaultAbility(mechanic),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    const crew = setup({ crew: chief.sub });
    await expect(
      crew.service.review(
        TICKET,
        ISSUE,
        body('GOOD'),
        chief,
        defaultAbility(chief),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(crew.tx.repairIssue.update).not.toHaveBeenCalled();
  });

  it('answers 404 for a missing ticket or an issue not on it', async () => {
    await expect(
      setup({ ticket: null }).service.review(
        TICKET,
        ISSUE,
        body('GOOD'),
        chief,
        defaultAbility(chief),
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      setup({ issue: null }).service.review(
        TICKET,
        ISSUE,
        body('GOOD'),
        chief,
        defaultAbility(chief),
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('answers 409 TICKET_NOT_FOR_VERIFICATION outside For verification', async () => {
    const { service } = setup({ status: RepairStatus.IN_PROGRESS });
    const error = await service
      .review(TICKET, ISSUE, body('GOOD'), chief, defaultAbility(chief))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toMatchObject({
      code: 'TICKET_NOT_FOR_VERIFICATION',
    });
  });

  it('answers a stale 409 with no code when lastUpdatedAt is old', async () => {
    const { tx, service } = setup();
    const error = await service
      .review(
        TICKET,
        ISSUE,
        body('GOOD', undefined, '2026-10-01T00:00:00.000Z'),
        chief,
        defaultAbility(chief),
      )
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).not.toHaveProperty(
      'code',
    );
    expect(tx.repairIssue.update).not.toHaveBeenCalled();
  });
});
