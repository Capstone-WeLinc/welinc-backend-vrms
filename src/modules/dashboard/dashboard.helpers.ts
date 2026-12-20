import { RepairStatus, type ReferralSource } from '@prisma/client';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import { manilaDay } from '../notifications/notification-catalog';
import type {
  DashboardSections,
  NeedYouKind,
  NeedYouRow,
  SectionResult,
} from './dashboard.types';

export const SECTION_TIMEOUT_MS = 5_000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const MANILA_OFFSET_MS = 8 * HOUR_MS;

export const FREE_BLOCKING_STATUSES: readonly RepairStatus[] = [
  RepairStatus.ASSIGNED,
  RepairStatus.IN_PROGRESS,
  RepairStatus.ON_HOLD,
];

export const NEED_YOU_KEYS: readonly PermissionKey[] = [
  'ticket.view_all',
  'integration.respond',
  'ticket.outsource.approve',
  'ticket.verify',
  'ticket.assign',
  // Spec 0049, AC-21: Hold to confirm
  'ticket.hold.approve',
];

// Spec 0049, AC-21: parts late after late, on hold too long after approval, hold to confirm
// after sign off
export const NEED_YOU_ORDER: readonly NeedYouKind[] = [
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
];

const NEED_YOU_RANK: Record<NeedYouKind, number> = Object.fromEntries(
  NEED_YOU_ORDER.map((kind, index) => [kind, index]),
) as Record<NeedYouKind, number>;

export type SectionSelection = {
  pulse: boolean;
  chart: boolean;
  needYou: boolean;
  team: boolean;
  myWork: boolean;
};

export function selectSections(
  ability: AppAbility,
  options: { inRoster: boolean; hasSingleGarage: boolean },
): SectionSelection {
  const can = (key: PermissionKey) => ability.can(key, 'Permission');
  const viewAll = can('ticket.view_all');
  return {
    pulse: viewAll,
    chart: viewAll,
    needYou: NEED_YOU_KEYS.some(can),
    team: can('mechanics.view') && options.hasSingleGarage,
    myWork: options.inRoster && !viewAll,
  };
}

export async function runWithLimit<T>(
  work: () => Promise<T>,
  limitMs = SECTION_TIMEOUT_MS,
  onError?: (error: unknown) => void,
): Promise<SectionResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Dashboard section timed out after ${limitMs}ms`)),
      limitMs,
    );
  });
  try {
    return await Promise.race([work(), timeout]);
  } catch (error) {
    onError?.(error);
    return { error: true };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function buildSectionsInParallel(
  builders: Partial<{
    [K in keyof DashboardSections]: () => Promise<
      Exclude<DashboardSections[K], { error: true } | undefined>
    >;
  }>,
  limitMs = SECTION_TIMEOUT_MS,
  onError?: (section: keyof DashboardSections, error: unknown) => void,
): Promise<DashboardSections> {
  const keys = Object.keys(builders) as (keyof DashboardSections)[];
  const entries = await Promise.all(
    keys.map(async (key) => {
      // Each builder answers its own section; the map type is checked at the call site
      const fn = builders[key] as () => Promise<unknown>;
      const result = await runWithLimit(fn, limitMs, (err) =>
        onError?.(key, err),
      );
      return [key, result] as const;
    }),
  );
  return Object.fromEntries(entries);
}

/** UTC midnight stand-in for the Manila calendar day `at` falls on. */
function manilaDayStandIn(at: Date): Date {
  const shifted = new Date(at.getTime() + MANILA_OFFSET_MS);
  return new Date(
    Date.UTC(
      shifted.getUTCFullYear(),
      shifted.getUTCMonth(),
      shifted.getUTCDate(),
    ),
  );
}

function standInToInstant(standIn: Date): Date {
  return new Date(standIn.getTime() - MANILA_OFFSET_MS);
}

export function manilaDayKey(at: Date): string {
  return manilaDayStandIn(at).toISOString().slice(0, 10);
}

export function manilaDayStartInstant(at: Date): Date {
  return standInToInstant(manilaDayStandIn(at));
}

/** Last `count` Manila calendar days ending on `now`'s Manila day, oldest first. */
export function manilaLastDays(
  now: Date,
  count = 14,
): { days: string[]; from: Date; to: Date } {
  const today = manilaDayStandIn(now);
  const first = new Date(today.getTime() - (count - 1) * DAY_MS);
  const days: string[] = [];
  for (let i = 0; i < count; i += 1) {
    days.push(
      new Date(first.getTime() + i * DAY_MS).toISOString().slice(0, 10),
    );
  }
  return {
    days,
    from: standInToInstant(first),
    to: standInToInstant(new Date(today.getTime() + DAY_MS)),
  };
}

/** Monday 00:00 Manila through Sunday 00:00 Manila (6 Mon..Sat day buckets), plus next Monday. */
export function manilaWeekBounds(now: Date): {
  mondayStart: Date;
  sundayStart: Date;
  nextMondayStart: Date;
  monToSatDays: { day: string; from: Date; to: Date }[];
} {
  const today = manilaDayStandIn(now);
  const weekday = (today.getUTCDay() + 6) % 7;
  const monday = new Date(today.getTime() - weekday * DAY_MS);
  const monToSatDays: { day: string; from: Date; to: Date }[] = [];
  for (let i = 0; i < 6; i += 1) {
    const d = new Date(monday.getTime() + i * DAY_MS);
    monToSatDays.push({
      day: d.toISOString().slice(0, 10),
      from: standInToInstant(d),
      to: standInToInstant(new Date(d.getTime() + DAY_MS)),
    });
  }
  return {
    mondayStart: standInToInstant(monday),
    sundayStart: standInToInstant(new Date(monday.getTime() + 6 * DAY_MS)),
    nextMondayStart: standInToInstant(new Date(monday.getTime() + 7 * DAY_MS)),
    monToSatDays,
  };
}

export function manilaMonthBounds(now: Date): { from: Date; to: Date } {
  const today = manilaDayStandIn(now);
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  return {
    from: standInToInstant(new Date(Date.UTC(y, m, 1))),
    to: standInToInstant(new Date(Date.UTC(y, m + 1, 1))),
  };
}

const MANILA_WEEKDAY = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Manila',
  weekday: 'short',
});

export function manilaWeekdayShort(at: Date): string {
  return MANILA_WEEKDAY.format(at);
}

/** AC-9: under 5 min "Just now", under 1 h "35 min", under 48 h "45 h", then "2 days". */
export function formatAge(since: Date, now: Date): string {
  const diffMs = Math.max(0, now.getTime() - since.getTime());
  if (diffMs < 5 * MINUTE_MS) return 'Just now';
  if (diffMs < HOUR_MS) return `${Math.floor(diffMs / MINUTE_MS)} min`;
  if (diffMs < 48 * HOUR_MS) return `${Math.floor(diffMs / HOUR_MS)} h`;
  return `${Math.floor(diffMs / DAY_MS)} days`;
}

export function isMechanicFree(statuses: readonly RepairStatus[]): boolean {
  return !statuses.some((status) => FREE_BLOCKING_STATUSES.includes(status));
}

export function firstName(name: string | null | undefined): string {
  const trimmed = (name ?? '').trim();
  if (!trimmed) return '';
  return trimmed.split(/\s+/)[0];
}

export function personInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0][0].toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function formatPesos(amount: number): string {
  return `₱${amount.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function bmsNeedYouText(neededBy: Date | null): string {
  if (!neededBy) return 'BMS asked to hurry this repair';
  return `BMS needs it by ${manilaWeekdayShort(neededBy)}`;
}

type RawFinding = {
  system?: unknown;
  category?: unknown;
  label?: unknown;
  note?: unknown;
};

function normalizeSystemWord(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === 'brakes') return 'brake';
  return lower;
}

function inferFindingSystem(finding: RawFinding | undefined): string | null {
  if (!finding) return null;
  for (const explicit of [finding.system, finding.category]) {
    if (typeof explicit === 'string' && explicit.trim()) {
      return normalizeSystemWord(explicit);
    }
  }
  const label = typeof finding.label === 'string' ? finding.label.trim() : '';
  const bracket = /^\[([^\]]+)\]/.exec(label);
  if (bracket?.[1]?.trim()) return normalizeSystemWord(bracket[1]);

  const text =
    `${label} ${typeof finding.note === 'string' ? finding.note : ''}`.toLowerCase();
  if (/\b(brake|lining|pad|caliper|rotor|drum)\b/.test(text)) return 'brake';
  if (
    /\b(headlight|light|beam|lamp|battery|alternator|starter|fuse|wiring|electrical|wiper)\b/.test(
      text,
    )
  ) {
    return 'electrical';
  }
  if (/\b(clutch|gear|transmission|differential|axle)\b/.test(text)) {
    return 'transmission';
  }
  if (/\b(spring|shock|suspension|steering|tire|wheel)\b/.test(text)) {
    return 'suspension';
  }
  if (
    /\b(radiator|coolant|overheat|overheating|aircon|cooling|thermostat|water pump)\b/.test(
      text,
    )
  ) {
    return 'cooling';
  }
  if (/\b(fuel|injector)\b/.test(text)) return 'fuel';
  if (/\b(engine|oil|exhaust|belt|turbo|smoke)\b/.test(text)) return 'engine';
  return null;
}

function withArticle(nounPhrase: string): string {
  return /^[aeiou]/i.test(nounPhrase) ? `an ${nounPhrase}` : `a ${nounPhrase}`;
}

export function vmmsNeedYouText(
  source: ReferralSource,
  findings: unknown,
): string {
  const list = Array.isArray(findings) ? (findings as RawFinding[]) : [];
  const more = list.length > 1 ? ` and ${list.length - 1} more` : '';
  if (source === 'FUEL_ANOMALY') {
    const system = inferFindingSystem(list[0]) ?? 'fuel';
    return `VMMMS found ${withArticle(`${system} problem`)}${more}`;
  }
  const system = inferFindingSystem(list[0]);
  const phrase = system ? withArticle(`${system} problem`) : 'a problem';
  return `VMMMS inspection found ${phrase}${more}`;
}

export function shopQuoteNeedYouText(finalCost: number | null): string {
  if (finalCost === null) return 'Shop quote to approve';
  return `Shop quote ${formatPesos(finalCost)} to approve`;
}

export function signoffNeedYouText(
  mechanicName: string | null,
  holdsGaragesAll: boolean,
): string {
  const first = firstName(mechanicName);
  if (holdsGaragesAll) {
    return first
      ? `${first} finished, waiting for sign off`
      : 'Waiting for sign off';
  }
  return first ? `${first} finished, ready to sign off` : 'Ready to sign off';
}

const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/** Spec 0049, AC-21: "Parts late, expected Tue" (another reason: "Late back to work, ..."). */
export function partsLateNeedYouText(
  reasonCode: string | null,
  expectedAt: Date,
): string {
  const day = manilaDay(expectedAt);
  return reasonCode === 'parts'
    ? `Parts late, expected ${day}`
    : `Late back from the hold, expected ${day}`;
}

/** Spec 0049, AC-21: "On hold 9 days, waiting for parts". */
export function holdTooLongNeedYouText(
  reasonName: string,
  startedAt: Date,
  now: Date,
): string {
  const days = Math.floor((now.getTime() - startedAt.getTime()) / 86_400_000);
  return `On hold ${days} ${days === 1 ? 'day' : 'days'}, ${lower(reasonName)}`;
}

/** Spec 0049, AC-21: "The mechanic put it on hold, waiting for parts". */
export function holdToConfirmNeedYouText(reasonName: string): string {
  return `The mechanic put it on hold, ${lower(reasonName)}`;
}

export function handoffNeedYouText(requesterName: string | null): string {
  const first = firstName(requesterName);
  return first ? `${first} wants to hand it off` : 'Wants to hand it off';
}

export function noMechanicNeedYouText(
  createdAt: Date,
  now: Date,
  movedFromGarage: string | null,
): string {
  if (movedFromGarage) {
    return `Moved here from ${movedFromGarage}, no mechanic`;
  }
  const age = formatAge(createdAt, now);
  return age === 'Just now'
    ? 'No mechanic, came in just now'
    : `No mechanic, came in ${age} ago`;
}

/** A ticket whose work had started when its last mechanic left (a deleted account). */
export function noMechanicStartedNeedYouText(): string {
  return 'Work started, no mechanic now';
}

export type NeedYouCandidate = NeedYouRow & {
  vehicleId: string;
  sinceDate: Date;
};

/**
 * AC-12, AC-13: keeps at most one row per truck (most serious reason in NEED_YOU_ORDER),
 * then sorts oldest waiting first.
 */
export function pickAndSortNeedYou(
  candidates: readonly NeedYouCandidate[],
): NeedYouRow[] {
  const byTruck = new Map<string, NeedYouCandidate>();
  for (const candidate of candidates) {
    const current = byTruck.get(candidate.vehicleId);
    if (!current) {
      byTruck.set(candidate.vehicleId, candidate);
      continue;
    }
    const nextRank = NEED_YOU_RANK[candidate.kind];
    const currentRank = NEED_YOU_RANK[current.kind];
    if (
      nextRank < currentRank ||
      (nextRank === currentRank &&
        candidate.sinceDate.getTime() < current.sinceDate.getTime())
    ) {
      byTruck.set(candidate.vehicleId, candidate);
    }
  }

  return [...byTruck.values()]
    .sort(
      (a, b) =>
        a.sinceDate.getTime() - b.sinceDate.getTime() ||
        NEED_YOU_RANK[a.kind] - NEED_YOU_RANK[b.kind] ||
        a.plate.localeCompare(b.plate),
    )
    .map((entry) => {
      // vehicleId and sinceDate only sort the list; the answer leaves them out
      const { vehicleId, sinceDate, ...row } = entry;
      void vehicleId;
      void sinceDate;
      return row;
    });
}
