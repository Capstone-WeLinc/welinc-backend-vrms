import { ForbiddenException } from '@nestjs/common';
import { RepairStatus } from '@prisma/client';
import { UserRole } from '../../auth/built-in-roles.testing';
import {
  defaultAbility,
  defaultKeys,
} from '../../auth/permissions/permissions.fake';
import { buildAbility } from '../../auth/permissions/ability.factory';
import { PrismaService } from '../../shared/prisma.service';
import { loadTicketKnowledge } from '../knowledge/knowledge-ticket-view';
import { RepairsService } from './repairs.service';
import { FakeSettings } from '../../settings/settings.fake';
import { FakeEmbeddings } from '../ai/embedding.fake';
import { FakeFleet } from '../integrations/fleet/vmms-fleet.fake';
import { photoRows } from './photo-rules.fake';
import { fakeNotifications } from '../notifications/notifications.fake';
import { fakeTimeEntries } from './time-log/time-entries.fake';

// Spec 0029 (child 0003): the BMS writers and the banner read, tested in their own specs
jest.mock('../integrations/bms/bms-repair-updates', () => ({
  ...jest.requireActual<object>('../integrations/bms/bms-repair-updates'),
  queueBmsRepairUpdate: jest.fn(() => Promise.resolve({ deliveryId: 'b-1' })),
}));
jest.mock('../integrations/bms/expedite-answers', () => ({
  ...jest.requireActual<object>('../integrations/bms/expedite-answers'),
  declineWaitingExpedites: jest.fn(() => Promise.resolve(0)),
}));
jest.mock('../knowledge/knowledge-ticket-view', () => {
  const actual = jest.requireActual<
    typeof import('../knowledge/knowledge-ticket-view')
  >('../knowledge/knowledge-ticket-view');
  return {
    ...actual,
    loadTicketKnowledge: jest.fn(actual.loadTicketKnowledge),
  };
});
jest.mock('./expedite-views', () => ({
  ...jest.requireActual<object>('./expedite-views'),
  waitingExpedites: jest.fn(() => Promise.resolve([])),
}));

// Spec 0011, AC-11, AC-12 and AC-12a under the default matrix: who may work or administer a
// ticket, what costs they see, and the per ticket flags the web app shows buttons from.

type Caller = {
  sub: string;
  email: string;
  name: string;
  roles: { role: UserRole; system: string }[];
  system: string;
};

const caller = (sub: string, ...roles: UserRole[]): Caller => ({
  sub,
  email: `${sub}@welinc.com`,
  name: sub,
  roles: roles.map((role) => ({ role, system: 'VRMS' })),
  system: 'VRMS',
});

const admin = caller('admin', UserRole.ADMIN);
const chief = caller('chief', UserRole.CHIEF_MECHANIC);
const mechanic = caller('mechanic', UserRole.MECHANIC);
const adminMechanic = caller('both', UserRole.ADMIN, UserRole.MECHANIC);

const TICKET = '00000000-0000-4000-8000-0000000000aa';
const LOADED = new Date('2026-10-29T01:00:00.000Z');
const AT = LOADED.toISOString();

/** A ticket shaped like ticketInclude(), assigned to the welinc-auth user `owner`. */
function ticketOf(owner: string, status: RepairStatus) {
  return {
    id: TICKET,
    repairNumber: 'REP-1',
    repairStatus: status,
    priority: 'HIGH',
    odometer: 1000,
    dueAt: null,
    dueAtSource: null,
    reportedByName: 'admin',
    verifiedByName: null,
    verifiedAt: null,
    createdAt: LOADED,
    updatedAt: LOADED,
    lastActivityAt: LOADED,
    statusChangedAt: LOADED,
    closedAt: null,
    cancellationReason: null,
    remarks: null,
    partsCost: 3000,
    laborCost: 1000,
    totalCost: 4000,
    isLumpSum: true,
    isUnlocked: false,
    unlockReason: null,
    vehicleId: 'v1',
    vehicle: { plateNumber: 'ABC 123', model: 'Hilux', status: 'UNDER_REPAIR' },
    driver: { name: 'Driver', licenseNumber: 'driver', isVerified: true },
    garage: { name: 'Sta. Rosa' },
    assignments: [
      {
        mechanicId: `row-${owner}`,
        mechanic: { id: `row-${owner}`, name: owner, authUserId: owner },
      },
    ],
    repairParts: [],
    transferRequests: [],
    issues: [],
  };
}

function setup(owner: string, status: RepairStatus = RepairStatus.ASSIGNED) {
  const row = ticketOf(owner, status);
  const tx = {
    ticketAssignment: { findFirst: jest.fn().mockResolvedValue(null) },
    knowledgeOffer: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
    knowledgeEntry: { findMany: jest.fn().mockResolvedValue([]) },
    // Spec 0042, AC-23: the close fills the fix note checks in one write
    $executeRaw: jest.fn().mockResolvedValue(0),
    timeEntry: fakeTimeEntries(),
    attachment: { groupBy: jest.fn().mockResolvedValue(photoRows()) },
    // Spec 0038: the detail's outside shop job
    outsourcedJob: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    // Spec 0049: no ended hold to decide, no hold parts to add
    ticketHold: { findFirst: jest.fn().mockResolvedValue(null) },
    ticketHoldPart: { count: jest.fn().mockResolvedValue(0) },
    repairTicket: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: jest.fn().mockResolvedValue(row),
      // A step tick reads the ticket inside its transaction (spec 0021, AC-4)
      findUnique: jest.fn().mockResolvedValue(row),
    },
    repairIssue: {
      // Spec 0035 child 0002: no review marks
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    // Spec 0034, AC-8: no waiting transfer request to close
    transferRequest: { findFirst: jest.fn().mockResolvedValue(null) },
    vehicle: {
      update: jest.fn().mockResolvedValue({}),
      findUniqueOrThrow: jest
        .fn()
        .mockResolvedValue({ odometer: 900, status: 'UNDER_REPAIR' }),
    },
    vehicleChange: { create: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    // Spec 0049: no ended hold to decide, no hold parts to add
    ticketHold: { findFirst: jest.fn().mockResolvedValue(null) },
    ticketHoldPart: { count: jest.fn().mockResolvedValue(0) },
    repairTicket: {
      findUnique: jest.fn().mockResolvedValue(row),
      findMany: jest.fn().mockResolvedValue([row]),
      count: jest.fn().mockResolvedValue(1),
      // Spec 0033, AC-12: the detail's vehicleOpenTicket on a finished ticket
      findFirst: jest.fn().mockResolvedValue(null),
    },
    timeEntry: fakeTimeEntries(),
    attachment: { groupBy: jest.fn().mockResolvedValue(photoRows()) },
    // Spec 0038: the detail's outside shop job
    outsourcedJob: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    auditLog: { findMany: jest.fn().mockResolvedValue([]) },
    // Typical hours for linked entries; this ticket has none
    $queryRaw: jest.fn().mockResolvedValue([]),
    $transaction: jest.fn((run: (client: typeof tx) => unknown) => run(tx)),
  };
  return {
    prisma,
    tx,
    service: new RepairsService(
      prisma as unknown as PrismaService,
      new FakeSettings(),
      new FakeEmbeddings().asService(),
      new FakeFleet().asClient(),
      fakeNotifications(),
    ),
  };
}

const updateData = (mock: jest.Mock) =>
  (mock.mock.calls[0] as [{ data: Record<string, unknown> }])[0].data;

describe('ticket can flags (AC-12a)', () => {
  it("gives a chief work on their own ticket and nothing on another mechanic's", async () => {
    const own = await setup('chief').service.findOne(
      TICKET,
      defaultAbility(chief),
    );
    const other = await setup('mechanic').service.findOne(
      TICKET,
      defaultAbility(chief),
    );
    const none = {
      work: false,
      administer: false,
      verify: false,
      editCosts: false,
      unlock: false,
      assign: false,
      edit: false,
      editChecklist: false,
      editDueDate: false,
      outsource: false,
      bringBack: false,
      editShopCost: false,
      // Spec 0035 child 0002: only while For verification
      reviewIssues: false,
    };
    // Spec 0014, AC-6: verify on any readable ticket except their own. Spec 0023, AC-1: the
    // chief holds ticket.view_all, so checklist editing reaches every ticket
    // Spec 0030, AC-8: the chief changes due dates by default, on any open ticket they can see.
    // Spec 0038, AC-2: and sends any sendable ticket to an outside shop. Chief Mechanics encode
    // costs by default
    expect(own.can).toEqual({
      ...none,
      work: true,
      editCosts: true,
      assign: true,
      editChecklist: true,
      editDueDate: true,
      outsource: true,
    });
    expect(other.can).toEqual({
      ...none,
      verify: true,
      assign: true,
      editCosts: true,
      editChecklist: true,
      editDueDate: true,
      outsource: true,
    });
  });

  it('gives an admin administer, verify, cost editing and unlock on any ticket, and no work', async () => {
    const res = await setup('mechanic').service.findOne(
      TICKET,
      defaultAbility(admin),
    );
    expect(res.can).toEqual({
      work: false,
      administer: true,
      verify: true,
      editCosts: true,
      unlock: true,
      assign: true,
      // Spec 0019, AC-1: ticket.edit is Admin only by default
      edit: true,
      editChecklist: true,
      editDueDate: true,
      outsource: true,
      bringBack: false,
      editShopCost: false,
      reviewIssues: false,
    });
  });

  // Spec 0014, AC-13: the moves this caller may make now, on single ticket responses only
  it('sends a chief only Start work on their own Assigned ticket, and nothing on another', async () => {
    const own = await setup('chief').service.findOne(
      TICKET,
      defaultAbility(chief),
    );
    const other = await setup('mechanic').service.findOne(
      TICKET,
      defaultAbility(chief),
    );
    expect(own.moves).toEqual([
      {
        to: 'IN_PROGRESS',
        label: 'Start work',
        kind: 'forward',
        needs: null,
        blockedBy: null,
      },
    ]);
    expect(other.moves).toEqual([]);
  });

  it('sends resolutions as the need of Send for verification while the knowledge base is on', async () => {
    const res = await setup('chief', RepairStatus.IN_PROGRESS).service.findOne(
      TICKET,
      defaultAbility(chief),
    );
    expect(res.moves).toEqual([
      {
        to: 'FOR_VERIFICATION',
        label: 'Send for verification',
        kind: 'forward',
        needs: 'resolutions',
        blockedBy: null,
      },
    ]);
  });

  it('sends no moves on a finished ticket, and none on list rows', async () => {
    const closed = await setup('mechanic', RepairStatus.CLOSED).service.findOne(
      TICKET,
      defaultAbility(admin),
    );
    expect(closed.moves).toEqual([]);
    const { data } = await setup('mechanic').service.findAll(
      {},
      defaultAbility(admin),
    );
    expect(data[0]).not.toHaveProperty('moves');
  });

  it('puts the flags on every list row too', async () => {
    const { data } = await setup('mechanic').service.findAll(
      {},
      defaultAbility(mechanic),
    );
    expect(data[0].can.work).toBe(true);
  });
});

describe('money without ticket.costs.view (spec 0039, AC-31)', () => {
  const retirement = {
    status: 'PENDING',
    reason: 'Frame cracked',
    estimatedRepairCost: 420000,
    decisionReason: null,
    decidedAt: null,
  };
  const withRetirement = (owner: string) => {
    const made = setup(owner);
    const row = {
      ...ticketOf(owner, RepairStatus.ASSIGNED),
      retirementRequest: retirement,
    };
    made.prisma.repairTicket.findUnique.mockResolvedValue(row);
    return made;
  };

  it('nulls the retirement estimate for a mechanic and keeps it for a chief', async () => {
    const asMechanic = await withRetirement('mechanic').service.findOne(
      TICKET,
      defaultAbility(mechanic),
    );
    const asChief = await withRetirement('mechanic').service.findOne(
      TICKET,
      defaultAbility(chief),
    );
    expect(asMechanic.retirement?.estimatedRepairCost).toBeNull();
    expect(asMechanic.retirement?.reason).toBe('Frame cracked');
    expect(asChief.retirement?.estimatedRepairCost).toBe(420000);
  });

  it('asks for known fix part prices only with ticket.costs.view', async () => {
    const load = jest.mocked(loadTicketKnowledge);
    const keys = defaultKeys(['ADMIN']);
    await setup('mechanic').service.findOne(
      TICKET,
      buildAbility(admin.sub, keys),
    );
    expect(load.mock.calls.at(-1)?.[1].costs).toBe(true);
    keys.delete('ticket.costs.view');
    await setup('mechanic').service.findOne(
      TICKET,
      buildAbility(admin.sub, keys),
    );
    expect(load.mock.calls.at(-1)?.[1].costs).toBe(false);
  });
});

describe('cost fields (AC-11)', () => {
  it('shows a chief the costs read only since spec 0015, and nulls them for a mechanic', async () => {
    const asChief = await setup('mechanic').service.findOne(
      TICKET,
      defaultAbility(chief),
    );
    const asMechanic = await setup('mechanic').service.findOne(
      TICKET,
      defaultAbility(mechanic),
    );
    const asAdmin = await setup('mechanic').service.findOne(
      TICKET,
      defaultAbility(admin),
    );
    expect(asChief).toMatchObject({
      partsCost: 3000,
      laborCost: 1000,
      totalCost: 4000,
    });
    expect(asMechanic).toMatchObject({
      partsCost: null,
      laborCost: null,
      totalCost: null,
      isUnlocked: false,
    });
    expect(asMechanic).not.toHaveProperty('repairParts');
    expect(asAdmin).toMatchObject({
      partsCost: 3000,
      laborCost: 1000,
      totalCost: 4000,
    });
  });

  it('sends isUnlocked on detail and list rows to a mechanic without exposing cost fields', async () => {
    const made = setup('mechanic', RepairStatus.CLOSED);
    const unlocked = {
      ...ticketOf('mechanic', RepairStatus.CLOSED),
      isUnlocked: true,
      unlockReason: 'Correct driver details',
    };
    made.prisma.repairTicket.findUnique.mockResolvedValue(unlocked);
    made.prisma.repairTicket.findMany.mockResolvedValue([unlocked]);

    const detail = await made.service.findOne(TICKET, defaultAbility(mechanic));
    const list = await made.service.findAll({}, defaultAbility(mechanic));

    for (const view of [detail, list.data[0]]) {
      expect(view).toMatchObject({
        isUnlocked: true,
        partsCost: null,
        laborCost: null,
        totalCost: null,
      });
      expect(view).not.toHaveProperty('isLumpSum');
      expect(view).not.toHaveProperty('unlockReason');
      expect(view).not.toHaveProperty('driverIsVerified');
      expect(view).not.toHaveProperty('repairParts');
    }
  });

  it('saves cost fields a chief sends with a status move (they encode costs by default)', async () => {
    const { tx, service } = setup('chief', RepairStatus.ASSIGNED);
    await service.updateStatus(
      TICKET,
      {
        status: RepairStatus.IN_PROGRESS,
        partsCost: 1,
        laborCost: 1,
        lastUpdatedAt: AT,
      },
      chief,
      defaultAbility(chief),
    );
    const data = updateData(tx.repairTicket.updateMany);
    expect(data).toHaveProperty('partsCost', 1);
  });
});

describe('work and administer (AC-12)', () => {
  it("refuses a chief moving another mechanic's ticket, though they may read it", async () => {
    const { prisma, service } = setup('mechanic', RepairStatus.ASSIGNED);
    const run = service.updateStatus(
      TICKET,
      { status: RepairStatus.IN_PROGRESS, lastUpdatedAt: AT },
      chief,
      defaultAbility(chief),
    );
    await expect(run).rejects.toBeInstanceOf(ForbiddenException);
    await expect(run).rejects.toThrow(
      "You can't make this move on this ticket.",
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("refuses a mechanic reading another mechanic's ticket", async () => {
    await expect(
      setup('chief').service.findOne(TICKET, defaultAbility(mechanic)),
    ).rejects.toThrow('You are not assigned to this repair ticket');
  });

  it('lets an admin close a ticket assigned to someone else', async () => {
    const { tx, service } = setup('mechanic', RepairStatus.FOR_VERIFICATION);
    await service.updateStatus(
      TICKET,
      { status: RepairStatus.CLOSED, lastUpdatedAt: AT },
      admin,
      defaultAbility(admin),
    );
    expect(updateData(tx.repairTicket.updateMany).repairStatus).toBe(
      RepairStatus.CLOSED,
    );
  });

  // Spec 0014, AC-6: being assigned blocks verifying, whatever else the caller holds
  it('refuses an assigned admin verifying their own ticket, and offers them no Verify', async () => {
    const { prisma, service } = setup('both', RepairStatus.FOR_VERIFICATION);
    const run = service.updateStatus(
      TICKET,
      { status: RepairStatus.CLOSED, lastUpdatedAt: AT },
      adminMechanic,
      defaultAbility(adminMechanic),
    );
    await expect(run).rejects.toBeInstanceOf(ForbiddenException);
    await expect(run).rejects.toThrow(
      "Someone else must verify work on a ticket you're assigned to.",
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();

    const read = await setup(
      'both',
      RepairStatus.FOR_VERIFICATION,
    ).service.findOne(TICKET, defaultAbility(adminMechanic));
    expect(read.moves.map((m) => m.to)).toEqual([RepairStatus.CANCELLED]);
  });

  it('lets a chief verify a ticket they are not assigned to, recording them as verifier', async () => {
    const { tx, service } = setup('mechanic', RepairStatus.FOR_VERIFICATION);
    await service.updateStatus(
      TICKET,
      { status: RepairStatus.CLOSED, lastUpdatedAt: AT },
      chief,
      defaultAbility(chief),
    );
    expect(updateData(tx.repairTicket.updateMany)).toMatchObject({
      repairStatus: RepairStatus.CLOSED,
      verifiedByUserId: 'chief',
    });
  });

  it('lets an admin without ticket.verify cancel but not close', async () => {
    const keys = defaultKeys(['ADMIN']);
    keys.delete('ticket.verify');
    const ability = buildAbility(admin.sub, keys);

    const close = setup('mechanic', RepairStatus.FOR_VERIFICATION);
    await expect(
      close.service.updateStatus(
        TICKET,
        { status: RepairStatus.CLOSED, lastUpdatedAt: AT },
        admin,
        ability,
      ),
    ).rejects.toThrow("You can't make this move on this ticket.");

    const cancel = setup('mechanic', RepairStatus.FOR_VERIFICATION);
    await cancel.service.updateStatus(
      TICKET,
      {
        status: RepairStatus.CANCELLED,
        cancellationReason: 'Duplicate',
        lastUpdatedAt: AT,
      },
      admin,
      ability,
    );
    expect(updateData(cancel.tx.repairTicket.updateMany).repairStatus).toBe(
      RepairStatus.CANCELLED,
    );
  });

  it('refuses a mechanic verifying, though the ticket is theirs to work', async () => {
    const { service } = setup('mechanic', RepairStatus.FOR_VERIFICATION);
    await expect(
      service.updateStatus(
        TICKET,
        { status: RepairStatus.CLOSED, lastUpdatedAt: AT },
        mechanic,
        defaultAbility(mechanic),
      ),
    ).rejects.toThrow("You can't make this move on this ticket.");
  });

  it('refuses ticket steps on a ticket the caller does not own', async () => {
    const { service } = setup('chief', RepairStatus.IN_PROGRESS);
    await expect(
      service.checkStep(
        TICKET,
        TICKET,
        TICKET,
        { checked: true },
        mechanic,
        defaultAbility(mechanic),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
