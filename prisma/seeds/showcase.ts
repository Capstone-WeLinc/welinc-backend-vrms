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
  | 'IN_PROGRESS'
  | 'SENT_BACK'
  | 'FOR_VERIFICATION'
  | 'DUE_TODAY'
  | 'LATE'
  | 'DUE_LATER'
  | 'ON_HOLD';

export type Slot = { state: ShowcaseState; crew: string[] };

const slot = (state: ShowcaseState, ...crew: string[]): Slot => ({
  state,
  crew,
});

/** In order of importance: a small fleet keeps the first ones. */
export const SHOWCASE: Record<string, Slot[]> = {
  'Sta. Rosa': [
    slot('IN_PROGRESS', JUAN, PEDRO, CHIEF_CREW),
    slot('SENT_BACK', JUAN, PEDRO),
    slot('FOR_VERIFICATION', JUAN),
    slot('FOR_VERIFICATION', PEDRO),
    slot('DUE_TODAY', JUAN, PEDRO),
    slot('LATE', JUAN, PEDRO),
    slot('DUE_LATER', JUAN, PEDRO),
    slot('ON_HOLD', JUAN, PEDRO),
  ],
  Pulilan: [
    slot('IN_PROGRESS', ISABEL, CARL),
    slot('SENT_BACK', ISABEL, CARL),
    slot('FOR_VERIFICATION', ISABEL, CARL),
    slot('DUE_TODAY', ISABEL, CARL),
    slot('LATE', ISABEL, CARL),
    slot('ON_HOLD', CARL, ISABEL),
  ],
  Marikina: [
    slot('IN_PROGRESS', ROMMEL),
    slot('SENT_BACK', ROMMEL),
    slot('FOR_VERIFICATION', ROMMEL),
    slot('DUE_TODAY', ROMMEL),
    slot('LATE', ROMMEL),
    slot('DUE_LATER', ROMMEL),
    slot('ON_HOLD', ROMMEL),
  ],
};

/** Trucks a garage keeps free, so a ticket can still be created live. */
const KEEP_FREE = 2;

/** The slots a garage with `trucks` trucks can hold: at least one, always leaving some free. */
export function showcaseSlots(garage: string, trucks: number): Slot[] {
  const slots = SHOWCASE[garage] ?? [];
  return slots.slice(0, Math.max(1, trucks - KEEP_FREE));
}
