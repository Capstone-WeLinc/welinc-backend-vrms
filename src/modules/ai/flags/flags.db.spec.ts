import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { defaultAbility } from '../../../auth/permissions/permissions.fake';
import type { PrismaService } from '../../../shared/prisma.service';
import { FlagsService } from './flags.service';

// covers: spec 0042 AC-27. Needs a real Postgres with every migration applied:
// set AI_JOBS_DB_URL to a throwaway database. Skipped otherwise.

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('flags and review', () => {
  let db: PrismaClient;
  let service: FlagsService;
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const ids = { garage: '', vehicle: '', ticket: '', issue: '', first: '' };
  const admin = {
    sub: '00000000-0000-4000-8000-000000000002',
    email: 'chief@welinc.com',
    name: 'Chief',
    roles: [{ system: 'VRMS', role: 'ADMIN' }],
  };
  const other = { ...admin, sub: '00000000-0000-4000-8000-000000000009' };
  const ability = () => defaultAbility(admin);
  const issue = () =>
    db.repairIssue.findUniqueOrThrow({ where: { id: ids.issue } });
  const suggestion = (id: string) =>
    db.aiIssueSuggestion.findUniqueOrThrow({ where: { id } });
  const make = (isCurrent: boolean) =>
    db.aiIssueSuggestion
      .create({
        data: {
          repairIssueId: ids.issue,
          repairTicketId: ids.ticket,
          kind: 'AI_GUESS',
          aiStatus: 'READY',
          inputHash: 'a'.repeat(64),
          embedModel: 'm',
          trigger: 'BACKGROUND',
          isCurrent,
        },
      })
      .then((s) => s.id);

  beforeAll(async () => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    service = new FlagsService(db as unknown as PrismaService);
    ids.garage = (await db.garage.create({ data: { name: `FLG ${tag}` } })).id;
    ids.vehicle = (
      await db.vehicle.create({ data: { plateNumber: `F${tag}`, model: 'T' } })
    ).id;
    const ticket = await db.repairTicket.create({
      data: {
        repairNumber: `FLG-${tag}`,
        vehicleId: ids.vehicle,
        garageId: ids.garage,
        odometer: 1,
        issues: { create: [{ description: `noise ${tag}` }] },
      },
      include: { issues: true },
    });
    ids.ticket = ticket.id;
    ids.issue = ticket.issues[0].id;
    ids.first = await make(true);
  });

  afterAll(async () => {
    await db.repairTicket.delete({ where: { id: ids.ticket } });
    await db.vehicle.delete({ where: { id: ids.vehicle } });
    await db.garage.delete({ where: { id: ids.garage } });
    await db.$disconnect();
  });

  it('keeps one flag per person, replacing it when changed', async () => {
    await service.flag(
      ids.first,
      { reason: 'TOO_VAGUE' },
      admin as never,
      ability(),
    );
    await service.flag(
      ids.first,
      { reason: 'OTHER', note: 'Not about this truck' },
      admin as never,
      ability(),
    );
    await service.flag(
      ids.first,
      { reason: 'WRONG_PARTS' },
      other as never,
      ability(),
    );
    const flags = await db.aiFlag.findMany({
      where: { suggestionId: ids.first },
    });
    expect(flags).toHaveLength(2);
    expect(flags.find((f) => f.userId === admin.sub)).toMatchObject({
      reason: 'OTHER',
      note: 'Not about this truck',
    });
    expect((await issue()).aiHiddenAt).toBeNull();
  });

  it('hides every AI part of the issue on Unsafe, and removing the flag does not unhide', async () => {
    await service.flag(
      ids.first,
      { reason: 'UNSAFE' },
      admin as never,
      ability(),
    );
    expect((await issue()).aiHiddenAt).not.toBeNull();
    await service.unflag(ids.first, admin as never, ability());
    expect((await issue()).aiHiddenAt).not.toBeNull();
    expect(
      await db.aiFlag.count({
        where: { suggestionId: ids.first, userId: admin.sub },
      }),
    ).toBe(0);
  });

  it('review Keep resolves the flags, unhides the suggestion and an Unsafe issue', async () => {
    await service.flag(
      ids.first,
      { reason: 'UNSAFE' },
      admin as never,
      ability(),
    );
    const result = await service.review(
      ids.first,
      { decision: 'KEEP' },
      admin as never,
    );
    expect(result.resolved).toBe(2);
    expect((await issue()).aiHiddenAt).toBeNull();
    expect((await suggestion(ids.first)).hiddenAt).toBeNull();
    const flags = await db.aiFlag.findMany({
      where: { suggestionId: ids.first },
    });
    expect(
      flags.every(
        (f) => f.status === 'KEPT' && f.resolvedByUserId === admin.sub,
      ),
    ).toBe(true);
    await expect(
      service.review(ids.first, { decision: 'KEEP' }, admin as never),
    ).rejects.toMatchObject({ response: { code: 'NOTHING_TO_REVIEW' } });
  });

  it('review Hide hides that suggestion and leaves an Unsafe issue hidden; a changed flag is open again', async () => {
    await service.flag(
      ids.first,
      { reason: 'UNSAFE' },
      admin as never,
      ability(),
    );
    await service.review(ids.first, { decision: 'HIDE' }, admin as never);
    expect((await suggestion(ids.first)).hiddenAt).not.toBeNull();
    expect((await issue()).aiHiddenAt).not.toBeNull();
    await service.flag(
      ids.first,
      { reason: 'TOO_VAGUE' },
      admin as never,
      ability(),
    );
    expect(
      (
        await db.aiFlag.findFirstOrThrow({
          where: { suggestionId: ids.first, userId: admin.sub },
        })
      ).status,
    ).toBe('OPEN');
  });
});
