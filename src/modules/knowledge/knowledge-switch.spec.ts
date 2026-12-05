import { Prisma, RepairStatus } from '@prisma/client';
import { switchesItself, switchUntouchedCopies } from './knowledge-switch';
import type { JwtUser } from './knowledge-actor';

// Spec 0044, AC-34: only an untouched copy on a ticket where work has not started switches.

const step = (text: string, extra = {}) => ({
  text,
  checkedAt: null as Date | null,
  origin: 'KNOWN_FIX',
  ...extra,
});
const copy = {
  repairStatus: RepairStatus.OPEN,
  workStartedAt: null as Date | null,
  steps: [step('Lift'), step('Swap')],
  versionSteps: ['Lift', 'Swap'],
};

describe('switchesItself', () => {
  it('switches an untouched copy before work starts', () => {
    expect(switchesItself(copy)).toBe(true);
  });

  it.each([
    ['work started', { workStartedAt: new Date() }],
    ['closed', { repairStatus: RepairStatus.CLOSED }],
    ['cancelled', { repairStatus: RepairStatus.CANCELLED }],
    [
      'a ticked step',
      { steps: [step('Lift', { checkedAt: new Date() }), step('Swap')] },
    ],
    [
      'an added step',
      { steps: [step('Lift'), step('Swap', { origin: 'ADDED' })] },
    ],
    ['reordered steps', { steps: [step('Swap'), step('Lift')] }],
    ['a shortened copy', { steps: [step('Lift')] }],
    ['no such version', { versionSteps: null }],
  ])('keeps the copy with %s', (_, change) => {
    expect(switchesItself({ ...copy, ...change })).toBe(false);
  });
});

describe('switchUntouchedCopies', () => {
  it('replaces the steps, raises the checklist lock and writes the System row', async () => {
    const issue = {
      id: 'i1',
      repairTicketId: 't1',
      knowledgeVersion: 1,
      repairTicket: { repairStatus: RepairStatus.OPEN, workStartedAt: null },
      steps: [step('Lift')],
    };
    const tx = {
      repairIssue: {
        findMany: jest.fn().mockResolvedValue([issue]),
        update: jest.fn(),
      },
      repairIssueStep: { deleteMany: jest.fn(), createMany: jest.fn() },
      knowledgeEntryVersion: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ number: 1, content: { steps: ['Lift'] } }]),
      },
      repairTicket: { updateMany: jest.fn() },
      auditLog: { create: jest.fn() },
      $queryRaw: jest.fn(),
    };
    const switched = await switchUntouchedCopies(
      tx as unknown as Prisma.TransactionClient,
      { id: 'e1', name: 'Brake pads', version: 2, steps: ['Lift', 'Torque'] },
      { email: 'chief@welinc.com', name: 'Chief' } as JwtUser,
    );
    expect(switched).toBe(1);
    expect(tx.repairIssue.update).toHaveBeenCalledWith({
      where: { id: 'i1' },
      data: { checklistVersion: { increment: 1 }, knowledgeVersion: 2 },
    });
    expect(tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'KNOWLEDGE_UPDATED',
        actorRole: 'SYSTEM',
        note: 'Guide updated to v2, published by Chief',
      }) as unknown,
    });
  });
});
