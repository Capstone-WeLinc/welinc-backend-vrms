// Spec 0032, the demo showcase: the demo mechanics' open work is not left to chance. Each garage
// with demo logins holds a fixed list of tickets, one per truck, that between them show every
// state a mechanic's screens have. The rest of the fleet stays simulated.

export const JUAN = 'mech.juan@welinc.com';
export const PEDRO = 'mech.pedro@welinc.com';
export const ROMMEL = 'mech.rommel@welinc.com';
export const ISABEL = 'mech.isabel@welinc.com';
export const CARL = 'mech.carl@welinc.com';
/** Sta. Rosa's chief covers a bay on a busy day, so the chief's own My work and Done have jobs. */
export const CHIEF_CREW = 'vrms.chief@welinc.com';
export const DEMO_MECHANICS = [JUAN, PEDRO, ROMMEL, ISABEL, CARL];

export type ShowcaseState =
  'IN_PROGRESS' | 'SENT_BACK' | 'FOR_VERIFICATION' | 'LATE' | 'ON_HOLD';

/** `due`: an In progress job whose due date is set by hand, today or on a later day. */
export type Slot = {
  state: ShowcaseState;
  crew: string[];
  due?: 'TODAY' | 'LATER';
};

const slot = (
  state: ShowcaseState,
  crew: string[],
  due?: Slot['due'],
): Slot => ({
  state,
  crew,
  due,
});

/**
 * In order of importance: a small fleet keeps the first ones. About a third of a 36 truck fleet is
 * in the shop: one In progress, one For verification and one late job a garage, plus one sent
 * back (Sta. Rosa) and one on hold (Pulilan).
 */
export const SHOWCASE: Record<string, Slot[]> = {
  'Sta. Rosa': [
    slot('IN_PROGRESS', [JUAN, PEDRO, CHIEF_CREW]),
    slot('FOR_VERIFICATION', [JUAN]),
    slot('LATE', [PEDRO, JUAN]),
    slot('SENT_BACK', [JUAN, PEDRO]),
  ],
  Pulilan: [
    slot('IN_PROGRESS', [ISABEL, CARL], 'TODAY'),
    slot('FOR_VERIFICATION', [ISABEL]),
    slot('LATE', [CARL, ISABEL]),
    slot('ON_HOLD', [CARL, ISABEL]),
  ],
  Marikina: [
    slot('IN_PROGRESS', [ROMMEL], 'LATER'),
    slot('FOR_VERIFICATION', [ROMMEL]),
    slot('LATE', [ROMMEL]),
  ],
};

/** Trucks a garage keeps free, so a ticket can still be created live. */
const KEEP_FREE = 2;

/** The slots a garage with `trucks` trucks can hold: at least one, always leaving some free. */
export function showcaseSlots(garage: string, trucks: number): Slot[] {
  const slots = SHOWCASE[garage] ?? [];
  return slots.slice(0, Math.max(1, trucks - KEEP_FREE));
}
