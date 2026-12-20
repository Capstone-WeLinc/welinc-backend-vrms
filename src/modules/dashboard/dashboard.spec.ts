import { ForbiddenException, Logger } from '@nestjs/common';
import { RepairStatus } from '@prisma/client';
import { buildAbility } from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import { defaultKeys } from '../../auth/permissions/permissions.fake';
import { FakeSettings } from '../../settings/settings.fake';
import type { PrismaService } from '../../shared/prisma.service';
import {
  bmsNeedYouText,
  buildSectionsInParallel,
  formatAge,
  handoffNeedYouText,
  holdToConfirmNeedYouText,
  holdTooLongNeedYouText,
  partsLateNeedYouText,
  isMechanicFree,
  manilaDayKey,
  manilaLastDays,
  manilaMonthBounds,
  manilaWeekBounds,
  NEED_YOU_ORDER,
  noMechanicNeedYouText,
  personInitials,
  pickAndSortNeedYou,
  runWithLimit,
  selectSections,
  shopQuoteNeedYouText,
  signoffNeedYouText,
  vmmsNeedYouText,
  type NeedYouCandidate,
} from './dashboard.helpers';
import { DashboardService } from './dashboard.service';

const USER_ID = '00000000-0000-4000-8000-0000000000a1';
const GARAGE_A = '00000000-0000-4000-8000-0000000000b1';
const GARAGE_B = '00000000-0000-4000-8000-0000000000b2';

function abilityWith(
  keys: Iterable<PermissionKey>,
  garages: readonly string[] | null = null,
) {
  return buildAbility(USER_ID, new Set(keys), garages);
}

describe('selectSections (spec 0047, AC-3, AC-6)', () => {
  it('selects Admin sections by key without team on All garages, and adds team when one garage is picked', () => {
    const admin = abilityWith(defaultKeys(['ADMIN']));
    expect(
      selectSections(admin, { inRoster: false, hasSingleGarage: false }),
    ).toEqual({
      pulse: true,
      chart: true,
      needYou: true,
      team: false,
      myWork: false,
    });
    expect(
      selectSections(admin, { inRoster: false, hasSingleGarage: true }),
    ).toEqual({
      pulse: true,
      chart: true,
      needYou: true,
      team: true,
      myWork: false,
    });
  });

  it('selects Chief sections by key and never myWork even when in the roster', () => {
    const chief = abilityWith(defaultKeys(['CHIEF_MECHANIC']), [GARAGE_A]);
    expect(
      selectSections(chief, { inRoster: true, hasSingleGarage: true }),
    ).toEqual({
      pulse: true,
      chart: true,
      needYou: true,
      team: true,
      myWork: false,
    });
  });

  it('selects only myWork for a roster mechanic without ticket.view_all', () => {
    const mech = abilityWith(defaultKeys(['MECHANIC']));
    expect(
      selectSections(mech, { inRoster: true, hasSingleGarage: false }),
    ).toEqual({
      pulse: false,
      chart: false,
      needYou: false,
      team: false,
      myWork: true,
    });
    expect(
      selectSections(mech, { inRoster: false, hasSingleGarage: false }),
    ).toEqual({
      pulse: false,
      chart: false,
      needYou: false,
      team: false,
      myWork: false,
    });
  });

  it('returns no sections for a custom role holding only knowledge.view (AC-6)', () => {
    const viewer = abilityWith(['knowledge.view']);
    expect(
      selectSections(viewer, { inRoster: false, hasSingleGarage: false }),
    ).toEqual({
      pulse: false,
      chart: false,
      needYou: false,
      team: false,
      myWork: false,
    });
  });

  it.each<PermissionKey>([
    'ticket.view_all',
    'integration.respond',
    'ticket.outsource.approve',
    'ticket.verify',
    'ticket.assign',
    // Spec 0049, AC-21: Hold to confirm
    'ticket.hold.approve',
  ])('enables needYou whenever %s is granted', (key) => {
    const custom = abilityWith([key]);
    expect(
      selectSections(custom, { inRoster: false, hasSingleGarage: false })
        .needYou,
    ).toBe(true);
  });
});

describe('timeout and error isolation (spec 0047, AC-4)', () => {
  it('isolates a throwing or timed out section as { error: true } while siblings succeed', async () => {
    const sections = await buildSectionsInParallel(
      {
        pulse: () => Promise.reject(new Error('db boom')),
        chart: () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ days: [] }), 200);
          }),
        needYou: () => Promise.resolve({ total: 0, rows: [] }),
      },
      30,
    );

    expect(sections).toEqual({
      pulse: { error: true },
      chart: { error: true },
      needYou: { total: 0, rows: [] },
    });
  });

  it('clears the timer and returns the section value when within the limit', async () => {
    const res = await runWithLimit(() => Promise.resolve({ ok: 1 }), 1_000);
    expect(res).toEqual({ ok: 1 });
  });

  it('returns { error: true } for one failing section in DashboardService while keeping others', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const now = new Date('2026-12-10T04:00:00.000Z');
    const prisma = {
      garage: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: GARAGE_A, name: 'Garage Alpha' }]),
      },
      repairTicket: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      mechanic: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      referral: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      $queryRaw: jest.fn().mockRejectedValue(new Error('SQL timeout')),
    } as unknown as PrismaService;

    const service = new DashboardService(prisma, new FakeSettings());
    const admin = abilityWith(defaultKeys(['ADMIN']));
    const out = await service.getDashboard(USER_ID, admin, undefined, now);

    expect(out.generatedAt).toBe(now.toISOString());
    expect(out.garage).toBeNull();
    expect(out.sections.chart).toEqual({ error: true });
    expect(out.sections.pulse).toEqual({
      mode: 'garages',
      total: 0,
      garages: [
        expect.objectContaining({
          id: GARAGE_A,
          name: 'Garage Alpha',
          free: 0,
          size: 0,
        }),
      ],
    });
    expect(out.sections.needYou).toEqual({ total: 0, rows: [] });
    jest.restoreAllMocks();
  });

  it('fails the whole call with 403 OTHER_GARAGE when garageId is outside caller garages (AC-2)', async () => {
    const prisma = {
      garage: { findFirst: jest.fn() },
    } as unknown as PrismaService;
    const service = new DashboardService(prisma, new FakeSettings());
    const chief = abilityWith(defaultKeys(['CHIEF_MECHANIC']), [GARAGE_A]);

    await expect(
      service.getDashboard(USER_ID, chief, GARAGE_B),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      service.getDashboard(USER_ID, chief, GARAGE_B),
    ).rejects.toMatchObject({ response: { code: 'OTHER_GARAGE' } });
  });
});

describe('Need you reason order, texts and deduplication (AC-12, AC-13)', () => {
  const baseTime = new Date('2026-12-10T04:00:00.000Z');
  const hoursAgo = (h: number) => new Date(baseTime.getTime() - h * 3_600_000);

  function candidate(
    vehicleId: string,
    plate: string,
    kind: (typeof NEED_YOU_ORDER)[number],
    agoHours: number,
  ): NeedYouCandidate {
    const sinceDate = hoursAgo(agoHours);
    return {
      vehicleId,
      ticketId: `t-${vehicleId}`,
      referralId: kind === 'vmms' ? `r-${vehicleId}` : null,
      plate,
      garageName: 'Garage Alpha',
      kind,
      text: `${kind} text`,
      since: sinceDate.toISOString(),
      sinceDate,
    };
  }

  // Spec 0049, AC-21: three hold kinds join the order of spec 0047 AC-13
  it('enforces the exact 12-reason severity order per truck and uses the winning reason age', () => {
    expect(NEED_YOU_ORDER).toEqual([
      'late',
      'partsLate',
      'bms',
      'vmms',
      'shopQuote',
      'approval',
      'holdTooLong',
      'costs',
      'signoff',
      'holdToConfirm',
      'handoff',
      'noMechanic',
    ]);

    for (let i = 0; i < NEED_YOU_ORDER.length - 1; i += 1) {
      const higher = NEED_YOU_ORDER[i];
      const lower = NEED_YOU_ORDER[i + 1];
      const picked = pickAndSortNeedYou([
        candidate('v1', 'AAA 111', lower, 50),
        candidate('v1', 'AAA 111', higher, 2),
      ]);
      expect(picked).toHaveLength(1);
      expect(picked[0].kind).toBe(higher);
      expect(picked[0].since).toBe(hoursAgo(2).toISOString());
    }
  });

  it('sorts distinct trucks oldest waiting first', () => {
    const rows = pickAndSortNeedYou([
      candidate('v1', 'BBB 222', 'late', 3),
      candidate('v2', 'AAA 111', 'noMechanic', 12),
      candidate('v3', 'CCC 333', 'bms', 30),
    ]);
    expect(rows.map((r) => r.plate)).toEqual(['CCC 333', 'AAA 111', 'BBB 222']);
  });

  // Spec 0049, AC-21
  it('formats the hold Need you texts', () => {
    const tue = new Date('2026-12-08T02:00:00.000Z');
    expect(partsLateNeedYouText('parts', tue)).toBe('Parts late, expected Tue');
    expect(partsLateNeedYouText('tool', tue)).toBe(
      'Late back from the hold, expected Tue',
    );
    expect(
      holdTooLongNeedYouText(
        'Waiting for parts',
        hoursAgo(9 * 24 + 5),
        baseTime,
      ),
    ).toBe('On hold 9 days, waiting for parts');
    expect(
      holdTooLongNeedYouText('Waiting for a tool', hoursAgo(30), baseTime),
    ).toBe('On hold 1 day, waiting for a tool');
    expect(holdToConfirmNeedYouText('Waiting for parts')).toBe(
      'The mechanic put it on hold, waiting for parts',
    );
  });

  it('formats Need you texts for BMS, VMMMS, shop quotes, sign off, handoff and no mechanic', () => {
    expect(bmsNeedYouText(new Date('2026-12-10T00:00:00.000Z'))).toBe(
      'BMS needs it by Thu',
    );
    expect(
      vmmsNeedYouText('INSPECTION', [
        { label: 'Air brake chamber', note: 'Leaking' },
      ]),
    ).toBe('VMMMS inspection found a brake problem');
    expect(
      vmmsNeedYouText('INSPECTION', [
        { system: 'Brakes', label: 'Pad wear' },
        { label: 'Lining' },
        { label: 'Drum' },
      ]),
    ).toBe('VMMMS inspection found a brake problem and 2 more');
    expect(
      vmmsNeedYouText('FUEL_ANOMALY', [{ label: '38% above average' }]),
    ).toBe('VMMMS found a fuel problem');
    expect(shopQuoteNeedYouText(12750)).toBe(
      'Shop quote ₱12,750.00 to approve',
    );
    expect(signoffNeedYouText('Tech-Alpha Crew', false)).toBe(
      'Tech-Alpha finished, ready to sign off',
    );
    expect(signoffNeedYouText('Tech-Alpha Crew', true)).toBe(
      'Tech-Alpha finished, waiting for sign off',
    );
    expect(handoffNeedYouText('Tech-Beta Crew')).toBe(
      'Tech-Beta wants to hand it off',
    );
    expect(noMechanicNeedYouText(hoursAgo(2), baseTime, null)).toBe(
      'No mechanic, came in 2 h ago',
    );
    expect(noMechanicNeedYouText(hoursAgo(2), baseTime, 'Garage Beta')).toBe(
      'Moved here from Garage Beta, no mechanic',
    );
  });
});

describe('age, Manila day/week/month and free helpers (AC-9, AC-10, AC-11)', () => {
  const now = new Date('2026-12-10T10:00:00.000Z');

  it('formats ages across the 5 min, 1 h and 48 h thresholds (AC-9)', () => {
    expect(formatAge(new Date(now.getTime() - 4 * 60_000), now)).toBe(
      'Just now',
    );
    expect(formatAge(new Date(now.getTime() - 35 * 60_000), now)).toBe(
      '35 min',
    );
    expect(formatAge(new Date(now.getTime() - 45 * 3_600_000), now)).toBe(
      '45 h',
    );
    expect(formatAge(new Date(now.getTime() - 48 * 3_600_000), now)).toBe(
      '2 days',
    );
  });

  it('computes Manila calendar days, Monday 00:00 week start and month bounds (AC-10)', () => {
    // 2026-12-09T17:30:00Z is 2026-12-10 01:30 Manila (Thursday)
    const instant = new Date('2026-12-09T17:30:00.000Z');
    expect(manilaDayKey(instant)).toBe('2026-12-10');

    const last14 = manilaLastDays(instant, 14);
    expect(last14.days).toHaveLength(14);
    expect(last14.days[0]).toBe('2026-11-27');
    expect(last14.days[13]).toBe('2026-12-10');

    const week = manilaWeekBounds(instant);
    // Monday 2026-12-07 00:00 Manila = 2026-12-06T16:00:00.000Z
    expect(week.mondayStart.toISOString()).toBe('2026-12-06T16:00:00.000Z');
    expect(week.monToSatDays.map((d) => d.day)).toEqual([
      '2026-12-07',
      '2026-12-08',
      '2026-12-09',
      '2026-12-10',
      '2026-12-11',
      '2026-12-12',
    ]);

    const month = manilaMonthBounds(instant);
    expect(month.from.toISOString()).toBe('2026-11-30T16:00:00.000Z');
    expect(month.to.toISOString()).toBe('2026-12-31T16:00:00.000Z');
  });

  it('marks a mechanic free only with no ASSIGNED, IN_PROGRESS or ON_HOLD ticket (AC-11)', () => {
    expect(isMechanicFree([])).toBe(true);
    expect(isMechanicFree([RepairStatus.FOR_VERIFICATION])).toBe(true);
    expect(isMechanicFree([RepairStatus.ASSIGNED])).toBe(false);
    expect(isMechanicFree([RepairStatus.IN_PROGRESS])).toBe(false);
    expect(isMechanicFree([RepairStatus.ON_HOLD])).toBe(false);
  });

  it('computes 1- or 2-letter initials cleanly', () => {
    expect(personInitials('Floor Tech Alpha')).toBe('FA');
    expect(personInitials('Solo')).toBe('S');
  });
});
