// Spec 0016, AC-19: the generic lookup lists. A list exists when it is in this catalog; values
// live in lookup_values, told apart by `list`.

export const VEHICLE_TYPE_LIST = 'vehicle_type';
export const CORPORATION_LIST = 'corporation';
// Spec 0034, AC-2: the reasons a mechanic picks when asking for a transfer (the migration seeds them)
export const TRANSFER_REASON_LIST = 'transfer_reason';
// Spec 0038: why a ticket went to an outside shop (the migration seeds them)
export const OUTSOURCE_REASON_LIST = 'outsource_reason';
// Spec 0049, AC-1: why a ticket is on hold (the migration seeds them, each with a fixed code)
export const HOLD_REASON_LIST = 'hold_reason';
// Spec 0051, AC-9: part names, so the same part is counted once (no seeded values; free text stays)
export const PART_LIST = 'part';

export const LOOKUP_LISTS = {
  [VEHICLE_TYPE_LIST]: { title: 'Vehicle types' },
  [CORPORATION_LIST]: { title: 'Corporations' },
  [TRANSFER_REASON_LIST]: { title: 'Transfer reasons' },
  [OUTSOURCE_REASON_LIST]: { title: 'Outsource reasons' },
  [HOLD_REASON_LIST]: { title: 'Hold reasons' },
  [PART_LIST]: { title: 'Parts' },
} as const;

/** Lists VMMS fills through the fleet sync (a truck's size). Settings shows them; nobody edits them here. */
const SYNCED_LISTS: readonly string[] = [VEHICLE_TYPE_LIST];

export function isSyncedList(list: string): boolean {
  return SYNCED_LISTS.includes(list);
}

export type LookupList = keyof typeof LOOKUP_LISTS;

export function isLookupList(name: string): name is LookupList {
  return Object.keys(LOOKUP_LISTS).includes(name);
}
