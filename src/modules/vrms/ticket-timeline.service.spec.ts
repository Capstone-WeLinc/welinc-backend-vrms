import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { UserRole } from '../../auth/built-in-roles.testing';
import { buildAbility } from '../../auth/permissions/ability.factory';
import { defaultAbility } from '../../auth/permissions/permissions.fake';
import { PrismaService } from '../../shared/prisma.service';
import { FakeSettings } from '../../settings/settings.fake';
import { FakeEmbeddings } from '../ai/embedding.fake';
import { FakeFleet } from '../integrations/fleet/vmms-fleet.fake';
import { fakeNotifications } from '../notifications/notifications.fake';
import { hiddenAuditEvents } from './audit-events';
import { RepairsService } from './repairs.service';
import { TicketTimelineService } from './ticket-timeline.service';

const TICKET = '11111111-1111-4111-8111-111111111111';
const FILE = '22222222-2222-4222-8222-222222222222';
const GONE = '33333333-3333-4333-8333-333333333333';

const person = (sub: string, role: UserRole) => ({
  sub,
  email: `${sub}@welinc.com`,
  name: sub,
  roles: [{ role, system: 'VRMS' }],
  system: 'VRMS',
});
const asAdmin = defaultAbility(person('a', UserRole.ADMIN));
const asMechanic = defaultAbility(person('m', UserRole.MECHANIC));
const readsNothing = buildAbility('x', new Set());

function row(id: string, action: string, changes: unknown[] = []) {
  return {
    id,
    action,
    actorUserId: 'a',
    actorName: 'Admin',
    actorEmail: 'a@welinc.com',
    actorRole: 'ADMIN',
    changes,
    note: null,
    createdAt: new Date('2026-11-30T08:00:00Z'),
    repairTicket: { id: TICKET, repairNumber: 'REP-1' },
  };
}

function setup(
  ticket: { isRepeatRepair: boolean } | null = { isRepeatRepair: false },
) {
  const prisma = {
    repairTicket: { findFirst: jest.fn().mockResolvedValue(ticket) },
    auditLog: { findMany: jest.fn().mockResolvedValue([]) },
    attachment: { findMany: jest.fn().mockResolvedValue([]) },
    ticketView: { findUnique: jest.fn().mockResolvedValue(null) },
    vrmsPerson: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const repairs = new RepairsService(
    prisma as unknown as PrismaService,
    new FakeSettings(),
    new FakeEmbeddings().asService(),
    new FakeFleet().asClient(),
    fakeNotifications(),
  );
  return {
    prisma,
    service: new TicketTimelineService(
      prisma as unknown as PrismaService,
      repairs,
    ),
  };
}

/** The AND list of the audit query. */
function auditFilters(mock: jest.Mock): Prisma.AuditLogWhereInput[] {
  const [args] = mock.mock.calls[0] as [
    { where: { AND: Prisma.AuditLogWhereInput[] } },
  ];
  return args.where.AND;
}

describe('TicketTimelineService.timeline (spec 0036)', () => {
  it('marks events by an actor who deleted their account', async () => {
    const { service, prisma } = setup();
    prisma.auditLog.findMany.mockResolvedValue([row('e1', 'STATUS_CHANGED')]);
    prisma.vrmsPerson.findMany.mockResolvedValue([{ authUserId: 'a' }]);
    const answer = await service.timeline(TICKET, {}, asAdmin, 'u');
    expect(answer.data[0]).toMatchObject({ actorDeleted: true });
    expect(prisma.vrmsPerson.findMany).toHaveBeenCalledWith({
      where: { authUserId: { in: ['a'] }, deleted: true },
      select: { authUserId: true },
    });
  });

  it('answers 404 to a mechanic not on the ticket, checking the ticket within their scope', async () => {
    const { service, prisma } = setup(null);
    await expect(service.timeline(TICKET, {}, asMechanic, 'u')).rejects.toThrow(
      NotFoundException,
    );
    const [args] = prisma.repairTicket.findFirst.mock.calls[0] as [
      { where: { AND: unknown[] } },
    ];
    // The scope comes first, so an unassigned ticket never matches (AC-1)
    expect(JSON.stringify(args.where.AND[0])).toContain('"authUserId":"m"');
    expect(args.where.AND[1]).toEqual({ id: TICKET });
    expect(prisma.auditLog.findMany).not.toHaveBeenCalled();
  });

  it('answers 404 without a query when the caller reads no tickets', async () => {
    const { service, prisma } = setup();
    await expect(
      service.timeline(TICKET, {}, readsNothing, 'u'),
    ).rejects.toThrow(NotFoundException);
    expect(prisma.repairTicket.findFirst).not.toHaveBeenCalled();
  });

  it('hides cost and document events from a mechanic, never from an Admin (AC-2)', async () => {
    const mech = setup();
    await mech.service.timeline(TICKET, {}, asMechanic, 'u');
    expect(auditFilters(mech.prisma.auditLog.findMany)).toContainEqual(
      hiddenAuditEvents(false),
    );

    const adm = setup();
    await adm.service.timeline(TICKET, {}, asAdmin, 'u');
    const filters = auditFilters(adm.prisma.auditLog.findMany);
    expect(filters).toEqual([{ repairTicketId: TICKET }]);
  });

  it('filters by category, forced to this ticket (AC-4)', async () => {
    const { service, prisma } = setup();
    await service.timeline(TICKET, { categories: ['CHECKLIST'] }, asAdmin, 'u');
    const filters = auditFilters(prisma.auditLog.findMany);
    expect(filters).toContainEqual({ repairTicketId: TICKET });
    const kind = filters.find((f) => 'action' in f) as {
      action: { in: string[] };
    };
    expect(kind.action.in).toContain('STEP_CHECKED');
    expect(kind.action.in).not.toContain('STATUS_CHANGE');
  });

  it('pages by cursor and refuses a bad one', async () => {
    const { service, prisma } = setup();
    prisma.auditLog.findMany.mockResolvedValue([
      row('44444444-4444-4444-8444-444444444441', 'CREATED'),
      row('44444444-4444-4444-8444-444444444442', 'LOCKED'),
    ]);
    const page = await service.timeline(TICKET, { limit: 1 }, asAdmin, 'u');
    expect(page.data).toHaveLength(1);
    expect(page.nextCursor).toEqual(expect.any(String));

    await expect(
      service.timeline(TICKET, { cursor: 'not-a-cursor' }, asAdmin, 'u'),
    ).rejects.toThrow(BadRequestException);
  });

  it('returns the recurring mark, and no seen time on a first visit (AC-5, AC-6)', async () => {
    const { service } = setup({ isRepeatRepair: true });
    const page = await service.timeline(TICKET, {}, asAdmin, 'u');
    expect(page.isRepeatRepair).toBe(true);
    expect(page.lastSeenAt).toBeNull();
  });

  it("returns the caller's own seen time for this ticket (AC-5)", async () => {
    const { service, prisma } = setup();
    prisma.ticketView.findUnique.mockResolvedValue({
      lastSeenAt: new Date('2026-11-30T09:00:00Z'),
    });
    const page = await service.timeline(TICKET, {}, asAdmin, 'u');
    expect(page.lastSeenAt).toBe('2026-11-30T09:00:00.000Z');
    expect(prisma.ticketView.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId_repairTicketId: { userId: 'u', repairTicketId: TICKET },
        },
      }),
    );
  });

  it('adds the file to attachment events, marking removed and missing ones (AC-3)', async () => {
    const { service, prisma } = setup();
    prisma.auditLog.findMany.mockResolvedValue([
      row('44444444-4444-4444-8444-444444444441', 'ATTACHMENT_ADDED', [
        { field: 'attachment', before: null, after: 'Before photo: brake.jpg' },
        { field: 'attachmentId', before: null, after: FILE },
        { field: 'kind', before: null, after: 'VEHICLE_PHOTO' },
      ]),
      row('44444444-4444-4444-8444-444444444442', 'ATTACHMENT_REMOVED', [
        { field: 'attachment', before: 'After photo: old.jpg', after: null },
        { field: 'attachmentId', before: null, after: GONE },
        { field: 'kind', before: null, after: 'PROOF' },
      ]),
      row('44444444-4444-4444-8444-444444444443', 'CREATED'),
    ]);
    prisma.attachment.findMany.mockResolvedValue([
      {
        id: FILE,
        kind: 'VEHICLE_PHOTO',
        fileName: 'brake.jpg',
        deletedAt: null,
      },
    ]);

    const { data } = await service.timeline(TICKET, {}, asAdmin, 'u');
    expect(data[0].file).toEqual({
      id: FILE,
      kind: 'VEHICLE_PHOTO',
      fileName: 'brake.jpg',
      removed: false,
    });
    expect(data[1].file).toEqual({
      id: GONE,
      kind: 'PROOF',
      fileName: 'old.jpg',
      removed: true,
    });
    expect(data[2].file).toBeUndefined();
  });

  it('leaves the cost category out of the catalog without ticket.costs.view (AC-4)', () => {
    const { service } = setup();
    const codes = (a: typeof asAdmin) =>
      service.catalog(a).map((c) => c.category);
    expect(codes(asAdmin)).toContain('COSTS');
    expect(codes(asMechanic)).not.toContain('COSTS');
    expect(codes(asMechanic)).toHaveLength(6);
  });
});
