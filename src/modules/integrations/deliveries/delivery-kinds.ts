import type { DeliveryKind, DeliveryTarget } from '@prisma/client';

// Spec 0029 (child 0004): where each kind of message goes, and the service token it needs.

/** The ticket columns that count each system's accepted versions. */
export type VersionColumn = 'vmmsEventVersion' | 'bmsEventVersion';

export type KindRoute = {
  target: DeliveryTarget;
  path: string;
  audience: 'VMMS' | 'BMS';
  scope: string;
  /**
   * The ticket column holding the last version the other system accepted. The worker fills
   * `eventVersion` from it at send time, so versions never skip.
   */
  versionColumn?: VersionColumn;
};

/**
 * The kinds sent over HTTP to another system. Notification email (spec 0031) and phone push
 * (spec 0035) have their own branches.
 */
export type HttpKind = Exclude<
  DeliveryKind,
  'NOTIFICATION_EMAIL' | 'NOTIFICATION_PUSH'
>;

export function isHttpKind(kind: DeliveryKind): kind is HttpKind {
  return kind !== 'NOTIFICATION_EMAIL' && kind !== 'NOTIFICATION_PUSH';
}

export const KIND_ROUTES: Record<HttpKind, KindRoute> = {
  REPAIR_EVENT: {
    target: 'VMMS',
    path: '/vmms/integrations/vrms/repair-events',
    audience: 'VMMS',
    scope: 'fleet.repair-status.write',
    versionColumn: 'vmmsEventVersion',
  },
  REFERRAL_REJECTED: {
    target: 'VMMS',
    path: '/vmms/integrations/vrms/referral-events',
    audience: 'VMMS',
    scope: 'repair.referral-status.write',
  },
  REPAIR_UPDATE: {
    target: 'BMS',
    path: '/bms/integrations/vrms/repair-updates',
    audience: 'BMS',
    scope: 'repair.update.write',
    versionColumn: 'bmsEventVersion',
  },
  EXPEDITE_ANSWER: {
    target: 'BMS',
    path: '/bms/integrations/vrms/expedite-answers',
    audience: 'BMS',
    scope: 'repair.update.write',
  },
  // Child 0005, AC-28: a ticket closed as beyond repair
  RETIREMENT_REQUEST: {
    target: 'VMMS',
    path: '/vmms/integrations/vrms/retirement-requests',
    audience: 'VMMS',
    scope: 'vehicle.retire.write',
  },
  // Child 0005, AC-29: a truck's issue category hit the repeat count
  REPEAT_REPAIR: {
    target: 'VMMS',
    path: '/vmms/integrations/vrms/repeat-repairs',
    audience: 'VMMS',
    scope: 'repair.repeat.write',
  },
  // Child 0005, AC-32: a truck VMMS doesn't have yet
  REGISTER_REQUEST: {
    target: 'VMMS',
    path: '/vmms/integrations/vrms/vehicle-register-requests',
    audience: 'VMMS',
    scope: 'vehicle.register.write',
  },
};
