import { Prisma } from '@prisma/client';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { UserRole } from '../../../auth/built-in-roles.testing';
import { PrismaService } from '../../../shared/prisma.service';
import { LookupsService } from './lookups.service';
import { lookupNameKey } from './lookup-name';

// Spec 0016, AC-19 and AC-20: the lookup write rules.

const admin = {
  sub: '00000000-0000-4000-8000-000000000002',
  email: 'vrms.admin@welinc.com',
  name: 'Victor Ramos',
  roles: [{ role: UserRole.ADMIN, system: 'VRMS' }],
  system: 'VRMS' as const,
};

function setup(
  over: { taken?: unknown; current?: unknown; top?: number } = {},
) {
  const tx = {
    lookupValue: {
      findUnique: jest.fn().mockResolvedValue(over.taken ?? null),
      findFirst: jest.fn().mockResolvedValue(over.current ?? null),
      aggregate: jest
        .fn()
        .mockResolvedValue({ _max: { sortOrder: over.top ?? 60 } }),
      create: jest.fn((args: { data: { name: string; sortOrder: number } }) =>
        Promise.resolve({
          id: 'new',
          isActive: true,
          name: args.data.name,
          sortOrder: args.data.sortOrder,
        }),
      ),
      update: jest.fn((args: { data: { name?: string; isActive?: boolean } }) =>
        Promise.resolve({
          id: 'v1',
          name: args.data.name ?? 'Trailer',
          isActive: args.data.isActive ?? true,
          sortOrder: 60,
        }),
      ),
    },
    lookupValueChange: { create: jest.fn().mockResolvedValue({}) },
    $executeRaw: jest.fn().mockResolvedValue(0),
  };
  const prisma = {
    $transaction: jest.fn((run: (c: typeof tx) => unknown) => run(tx)),
  };
  return {
    tx,
    service: new LookupsService(prisma as unknown as PrismaService),
  };
}

const actions = (tx: ReturnType<typeof setup>['tx']) =>
  (
    tx.lookupValueChange.create.mock.calls as [{ data: { action: string } }][]
  ).map((c) => c[0].data.action);

describe('lookupNameKey', () => {
  it('trims and lowercases', () => {
    expect(lookupNameKey('  Wing Van ')).toBe('wing van');
  });
});

describe('LookupsService', () => {
  it('answers 404 for an unknown list', async () => {
    await expect(setup().service.listActive('nope')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('adds a value at the highest sortOrder plus 10 and logs CREATE', async () => {
    const { service, tx } = setup({ top: 60 });
    const out = await service.create('corporation', { name: 'Reefer' }, admin);
    expect(out.sortOrder).toBe(70);
    expect(actions(tx)).toEqual(['CREATE']);
  });

  it('links typed part lines when a part is added, renamed or brought back, never when retired (spec 0051, AC-14)', async () => {
    const part = { id: 'v1', name: 'Fan belt', isActive: true, code: null };
    const runs: [
      Partial<typeof part>,
      { name?: string; isActive?: boolean },
    ][] = [
      [{}, { name: 'Drive belt' }],
      [{ isActive: false }, { isActive: true }],
    ];
    const added = setup();
    await added.service.create('part', { name: 'Fan belt' }, admin);
    // Cost lines, then hold parts
    expect(added.tx.$executeRaw).toHaveBeenCalledTimes(2);
    for (const [over, dto] of runs) {
      const s = setup({ current: { ...part, ...over } });
      await s.service.update('part', 'v1', dto, admin);
      expect(s.tx.$executeRaw).toHaveBeenCalledTimes(2);
    }
    const retired = setup({ current: part });
    await retired.service.update('part', 'v1', { isActive: false }, admin);
    expect(retired.tx.$executeRaw).not.toHaveBeenCalled();
    const other = setup();
    await other.service.create('corporation', { name: 'Reefer' }, admin);
    expect(other.tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('refuses to add or change a vehicle type, which VMMS owns (409 LOOKUP_SYNCED)', async () => {
    const { service, tx } = setup();
    const refusal = { response: { code: 'LOOKUP_SYNCED' } };
    await expect(
      service.create('vehicle_type', { name: 'Reefer' }, admin),
    ).rejects.toMatchObject(refusal);
    await expect(
      service.update('vehicle_type', 'v1', { isActive: false }, admin),
    ).rejects.toMatchObject(refusal);
    expect(tx.lookupValue.create).not.toHaveBeenCalled();
    expect(tx.lookupValue.update).not.toHaveBeenCalled();
  });

  it('answers 409 for a duplicate name', async () => {
    const { service, tx } = setup({ taken: { id: 'x' } });
    await expect(
      service.create('corporation', { name: 'Acme' }, admin),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.lookupValueChange.create).not.toHaveBeenCalled();
  });

  it('logs a rename, and a deactivate when both change', async () => {
    const { service, tx } = setup({
      current: { id: 'v1', name: 'Trailer', isActive: true, sortOrder: 60 },
    });
    await service.update(
      'corporation',
      'v1',
      { name: 'Flatbed', isActive: false },
      admin,
    );
    expect(actions(tx)).toEqual(['RENAME', 'DEACTIVATE']);
  });

  it('logs REACTIVATE, and writes nothing when nothing changes', async () => {
    const off = { id: 'v1', name: 'Trailer', isActive: false, sortOrder: 60 };
    const first = setup({ current: off });
    await first.service.update('corporation', 'v1', { isActive: true }, admin);
    expect(actions(first.tx)).toEqual(['REACTIVATE']);

    const same = setup({ current: { ...off, isActive: true } });
    await same.service.update(
      'corporation',
      'v1',
      { name: 'Trailer', isActive: true },
      admin,
    );
    expect(same.tx.lookupValue.update).not.toHaveBeenCalled();
  });

  it('refuses a rename to the name of another value', async () => {
    const { service } = setup({
      current: { id: 'v1', name: 'Trailer', isActive: true, sortOrder: 60 },
      taken: { id: 'other' },
    });
    await expect(
      service.update('corporation', 'v1', { name: 'Wing van' }, admin),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('refuses an empty patch', async () => {
    await expect(
      setup().service.update('corporation', 'v1', {}, admin),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  // Spec 0049, AC-1: coded values (hold reasons) are renamed, never retired
  it('refuses to retire a value that has a code (409 LOOKUP_CODED)', async () => {
    const { service, tx } = setup({
      current: {
        id: 'v1',
        name: 'Waiting for parts',
        isActive: true,
        sortOrder: 10,
        code: 'parts',
      },
    });
    await expect(
      service.update('hold_reason', 'v1', { isActive: false }, admin),
    ).rejects.toMatchObject({
      response: { code: 'LOOKUP_CODED' },
      status: 409,
    });
    expect(tx.lookupValue.update).not.toHaveBeenCalled();
  });

  it('renames a coded value; the code stays as it is', async () => {
    const { service, tx } = setup({
      current: {
        id: 'v1',
        name: 'Waiting for parts',
        isActive: true,
        sortOrder: 10,
        code: 'parts',
      },
    });
    await service.update(
      'hold_reason',
      'v1',
      { name: 'Parts on order' },
      admin,
    );
    const data = tx.lookupValue.update.mock.calls[0][0].data as Record<
      string,
      unknown
    >;
    expect(data).toEqual({ name: 'Parts on order', nameKey: 'parts on order' });
    expect(data).not.toHaveProperty('code');
  });

  it('retires an uncoded hold reason', async () => {
    const { service, tx } = setup({
      current: {
        id: 'v9',
        name: 'Waiting for paint',
        isActive: true,
        sortOrder: 50,
        code: null,
      },
    });
    await service.update('hold_reason', 'v9', { isActive: false }, admin);
    expect(tx.lookupValue.update).toHaveBeenCalled();
  });

  // Spec 0049: the web and the phone read a hold reason's code from the list
  it('returns each value with its code', async () => {
    const values = [
      {
        id: 'r1',
        name: 'Waiting for parts',
        code: 'parts',
        isActive: true,
        sortOrder: 10,
      },
    ];
    const findMany = jest.fn((args: Prisma.LookupValueFindManyArgs) =>
      Promise.resolve(args && values),
    );
    const prisma = { lookupValue: { findMany } };
    const service = new LookupsService(prisma as unknown as PrismaService);
    const listed = await service.listActive('hold_reason');
    expect(findMany.mock.calls[0][0].select).toMatchObject({ code: true });
    expect(listed[0].code).toBe('parts');
  });
});
