import type { ModuleName } from '../../settings/catalog';

// Spec 0011, AC-1: the one list of permission keys VRMS code checks. Since suite spec 0013
// (AC-25, AC-30) each key's label, group, description, defaults and locks live in welinc-auth
// (prisma/catalog/vrms.ts), where suite admins edit the matrix; VRMS syncs a copy into
// role_permissions every 60 s. Here stay only the keys, the module that owns a key, and (in
// ability.factory.ts) the CASL rules.
//
// Rule for later features: a new action adds its key here and in welinc-auth's vrms.ts (Admin on
// and the other roles off unless its spec says otherwise), plus its CASL rule and its
// @RequirePermission. Until welinc-auth's matrix has it, the key counts as off.

// Suite spec 0018 child 0002, AC-32: every role welinc-auth's matrix answer names gets its cells,
// custom roles included, so no list of role codes lives here.

export type PermissionEntry = {
  key: string;
  /** Spec 0012, AC-10: while this module is off, the key is removed from every user. */
  module?: ModuleName;
};

export const PERMISSION_CATALOG = [
  { key: 'ticket.view' },
  { key: 'ticket.view_all' },
  { key: 'ticket.create' },
  { key: 'ticket.work' },
  { key: 'ticket.administer' },
  // Spec 0014, AC-5: Verify and Send back, never on a ticket the caller is assigned to
  { key: 'ticket.verify' },
  { key: 'ticket.costs.view' },
  { key: 'ticket.costs.edit' },
  // Spec 0019, AC-9: any open status, adding, removing or swapping; spec 0046: move a ticket to another garage
  { key: 'ticket.assign' },
  // Suite spec 0018 child 0002, AC-33: the mechanic roster is everyone whose roles grant it
  { key: 'ticket.assignable' },
  // Spec 0019, AC-1: details and issues after create; mechanics stay on ticket.assign
  { key: 'ticket.edit' },
  // Spec 0030, AC-8: the hand change and reset; the service also checks read on the ticket
  { key: 'ticket.due_date.edit' },
  { key: 'ticket.unlock' },
  // Spec 0033, AC-1: the one way around the transition table, with a reason
  { key: 'ticket.status.override' },
  // Spec 0038, AC-2 and AC-3: send to and bring back from an outside shop; the shop job's money and
  // closing; approving a shop cost (never your own close). The service also checks read on the ticket
  { key: 'ticket.outsource' },
  { key: 'ticket.outsource.costs' },
  { key: 'ticket.outsource.approve' },
  // Spec 0049, AC-8: confirm or reject a hold (never your own); the service checks read on the ticket
  { key: 'ticket.hold.approve' },
  // Spec 0023, AC-1: follows the caller's ticket visibility (assigned only without ticket.view_all)
  { key: 'ticket.checklist.edit' },
  // Spec 0017, AC-15: follows the caller's ticket visibility
  { key: 'ticket.files.add' },
  // Spec 0017, AC-15: receipts and other documents also need ticket.costs.view
  { key: 'ticket.documents.add' },
  // Spec 0017, AC-15 and AC-17: everyone may still remove the files they added themselves
  { key: 'ticket.files.remove_any' },
  // Spec 0052, AC-28: the only right that removes a photo from the VMMS inspection
  { key: 'ticket.files.remove_vmms' },
  // Spec 0039, AC-27: fix another person's time entries, never your own
  { key: 'ticket.time.manage' },
  { key: 'ai.use', module: 'ai' },
  // Spec 0029, AC-11: VMMS referrals, BMS expedite requests and failed deliveries
  { key: 'integration.respond' },
  { key: 'audit.view' },
  { key: 'analytics.view', module: 'analytics' },
  // Spec 0041, AC-31: the Reports page, its files, and other people's shared saved reports.
  // No CASL rule beyond the Permission flag: rows follow ticket visibility in the engine.
  { key: 'reports.view' },
  { key: 'reports.export' },
  { key: 'reports.manage' },
  // Spec 0039, AC-32: logged hours and efficiency per mechanic
  { key: 'reports.labour.view' },
  { key: 'config.read' },
  // Spec 0022, AC-1: the Team section on the Chief dashboard and the reads behind it
  { key: 'mechanics.view' },
  // Spec 0016, AC-21: the Vehicles section in Settings
  { key: 'vehicle.manage' },
  { key: 'knowledge.view', module: 'knowledge' },
  { key: 'knowledge.suggest', module: 'knowledge' },
  { key: 'knowledge.edit', module: 'knowledge' },
  // Spec 0044, AC-44: works only together with knowledge.edit
  { key: 'knowledge.publish', module: 'knowledge' },
  // Suite spec 0013, AC-30, AC-31: the Users page as a team and work view (was users.manage)
  { key: 'team.manage' },
  // Spec 0046: "Work in every garage" and "Set people's garages" (Admin on, locked for Admin)
  { key: 'garages.all' },
  { key: 'team.garages.manage' },
  { key: 'settings.manage' },
  { key: 'lookups.manage' },
] as const satisfies readonly PermissionEntry[];

export type PermissionKey = (typeof PERMISSION_CATALOG)[number]['key'];

const BY_KEY = new Map<string, PermissionEntry>(
  PERMISSION_CATALOG.map((entry) => [entry.key, entry]),
);

export function catalogEntry(key: string): PermissionEntry | undefined {
  return BY_KEY.get(key);
}
