import { Ability, AbilityBuilder } from '@casl/ability';
import { createPrismaAbility, PrismaQuery, Subjects } from '@casl/prisma';
import type {
  IssueCategory,
  KnowledgeEntry,
  KnowledgeSuggestion,
  RepairTicket,
  TicketHold,
  TransferRequest,
} from '@prisma/client';
import type { PermissionKey } from './catalog';

// Spec 0011, CASL rules per key. Action names avoid `manage`, which CASL reads as "any action".
export type TicketAction =
  | 'read'
  | 'create'
  | 'work'
  | 'administer'
  | 'verify'
  | 'editCosts'
  | 'unlock'
  | 'overrideStatus'
  | 'assign'
  | 'edit'
  | 'publish'
  | 'editChecklist'
  | 'editDueDate'
  | 'addFiles'
  | 'addDocuments'
  | 'removeAny'
  // Spec 0052, AC-28: a photo from the VMMS inspection
  | 'removeVmms'
  // Spec 0046: outside shops, time fixes and the integration reply. Each is checked on the ticket
  | 'outsource'
  | 'outsourceCosts'
  | 'outsourceApprove'
  | 'manageTime'
  | 'respond'
  // Spec 0049: place a hold as an approver, resume or change one on any ticket in reach
  | 'approveHold';
/** Spec 0034: a transfer request is withdrawn by its requester and decided by someone else. */
export type TransferAction = 'withdraw' | 'decide';
export type AppAction =
  TicketAction | TransferAction | 'edit' | 'review' | PermissionKey;

export type AppSubjects =
  | Subjects<{
      RepairTicket: RepairTicket;
      KnowledgeEntry: KnowledgeEntry;
      IssueCategory: IssueCategory;
      KnowledgeSuggestion: KnowledgeSuggestion;
      TransferRequest: TransferRequest;
      TicketHold: TicketHold;
    }>
  | 'Permission';

export type AppAbility = Ability<[AppAction, AppSubjects], PrismaQuery>;

export const COST_FIELDS = ['partsCost', 'laborCost', 'totalCost'] as const;

/** Whether the caller holds ticket.costs.view, for money outside a ticket (spec 0013, AC-5). */
export function canViewCosts(ability: AppAbility): boolean {
  return ability.can('ticket.costs.view', 'Permission');
}

const owners = new WeakMap<AppAbility, string>();
const garageLists = new WeakMap<AppAbility, readonly string[] | null>();

/** Whose ability this is, for reads that show the caller their own figures (spec 0039, AC-16). */
export function abilityUserId(ability: AppAbility): string | null {
  return owners.get(ability) ?? null;
}

/**
 * The garage ids the caller may work in, or null for every garage (spec 0046). Code that writes
 * SQL uses it the way `abilityUserId` is used for the caller's own rows.
 */
export function garagesOf(ability: AppAbility): readonly string[] | null {
  return garageLists.get(ability) ?? null;
}

/**
 * Builds one caller's ability from their granted keys. Built per request and never shared,
 * because the ownership conditions carry the caller's own id (AC-9).
 *
 * `garages` is GarageAccess's answer (spec 0046): null means every garage, a list limits the
 * wider ticket rights to those garage ids. Nothing is limited without `ticket.view_all`, and
 * nothing is limited before `garages.all` has synced (AC-26), because GarageAccess answers null.
 */
export function buildAbility(
  userId: string,
  keys: ReadonlySet<PermissionKey>,
  garages: readonly string[] | null = null,
): AppAbility {
  const { can, cannot, build } = new AbilityBuilder<AppAbility>(
    createPrismaAbility,
  );
  const mine = {
    assignments: { some: { mechanic: { is: { authUserId: userId } } } },
  };
  // Spec 0046, AC-1: limited holders of ticket.view_all see and work only their garages' tickets
  // (plus their own assigned tickets, in `mine`). A ticket without a garageId denies (AC-2)
  const limited = garages !== null && keys.has('ticket.view_all');
  const here = limited ? { garageId: { in: [...garages] } } : null;

  /** A wider right: every ticket, or only the garages a limited holder handles. */
  const wide = (action: AppAction) => {
    if (here) can(action, 'RepairTicket', here);
    else can(action, 'RepairTicket');
  };
  /** A right that also covers a mechanic's own tickets (spec 0023 and 0017). */
  const wideOrMine = (action: AppAction) => {
    if (!keys.has('ticket.view_all')) {
      can(action, 'RepairTicket', mine);
      return;
    }
    wide(action);
    if (here) can(action, 'RepairTicket', mine);
  };

  for (const key of keys) {
    // The flag @RequirePermission checks
    can(key, 'Permission');

    switch (key) {
      case 'ticket.view':
        can('read', 'RepairTicket', mine);
        break;
      case 'ticket.view_all':
        wide('read');
        // Spec 0046, AC-1: assigned tickets stay readable in any garage
        if (here) can('read', 'RepairTicket', mine);
        break;
      case 'ticket.create':
        // Spec 0046, AC-19: a limited person creates tickets only in their garages
        wide('create');
        break;
      case 'ticket.work':
        can('work', 'RepairTicket', mine);
        // Spec 0034, AC-7: only the person who asked withdraws a transfer request
        can('withdraw', 'TransferRequest', { requestedByUserId: userId });
        break;
      case 'ticket.administer':
        // Spec 0046, AC-4: an Admin (garages.all) signs off in every garage
        wide('administer');
        break;
      case 'ticket.verify':
        wide('verify');
        break;
      case 'ticket.costs.edit':
        wide('editCosts');
        break;
      case 'ticket.assign':
        // Spec 0016, AC-16: a global right, like administer; not per assignment
        wide('assign');
        // Spec 0034, AC-5: deciding a transfer is assigning (the own request rule is below)
        can('decide', 'TransferRequest');
        break;
      case 'ticket.edit':
        // Spec 0019, AC-1: a global right like assign; the service also checks read on the ticket
        wide('edit');
        break;
      case 'ticket.due_date.edit':
        // Spec 0030, AC-8: a global right like edit; the service also checks read on the ticket
        wide('editDueDate');
        break;
      case 'ticket.unlock':
        wide('unlock');
        break;
      case 'ticket.status.override':
        // Spec 0033, AC-1: a global right like unlock; the service also checks read on the ticket
        wide('overrideStatus');
        break;
      case 'ticket.checklist.edit':
        // Spec 0023, AC-1: on any ticket with ticket.view_all, else only on assigned ones
        wideOrMine('editChecklist');
        break;
      case 'ticket.files.add':
        // Spec 0017, AC-15: everywhere the caller sees every ticket, else on their assigned ones
        wideOrMine('addFiles');
        break;
      case 'ticket.documents.add':
        // Spec 0017, AC-15: the 404 visibility check bounds it to tickets the caller can see.
        // Documents also need ticket.costs.view, checked per kind
        wide('addDocuments');
        break;
      case 'ticket.files.remove_any':
        wide('removeAny');
        break;
      case 'ticket.files.remove_vmms':
        wide('removeVmms');
        break;
      case 'ticket.outsource':
        // Spec 0046, Coverage: outside shop actions are checked on the ticket
        wide('outsource');
        break;
      case 'ticket.outsource.costs':
        wide('outsourceCosts');
        break;
      case 'ticket.outsource.approve':
        wide('outsourceApprove');
        break;
      case 'ticket.time.manage':
        wide('manageTime');
        break;
      case 'ticket.hold.approve':
        // Spec 0049, AC-5 and AC-9: place, confirm or reject a hold on a ticket in the garages
        // the caller handles (the own hold rule is below)
        wide('approveHold');
        can('decide', 'TicketHold');
        break;
      case 'integration.respond':
        wide('respond');
        break;
      case 'knowledge.view':
        can('read', 'KnowledgeEntry', { status: 'ACTIVE' });
        break;
      case 'knowledge.edit':
        can('read', 'KnowledgeEntry');
        can('edit', 'KnowledgeEntry');
        can('review', 'KnowledgeSuggestion');
        break;
      case 'knowledge.publish':
        // Spec 0044, AC-44: callers also check 'edit'
        can('publish', 'KnowledgeEntry');
        break;
      case 'lookups.manage':
        can('edit', 'IssueCategory');
        break;
      case 'knowledge.suggest':
        can('create', 'KnowledgeSuggestion');
        break;
    }
  }

  // After every can rule, since in CASL a later rule wins.
  // Spec 0014, AC-6: nobody verifies a ticket they are assigned to, with the same ownership
  // condition as ticket.work
  cannot('verify', 'RepairTicket', mine);
  // Spec 0034, AC-10: nobody decides their own transfer request
  cannot('decide', 'TransferRequest', { requestedByUserId: userId });
  // Spec 0049, AC-9: nobody decides their own hold
  cannot('decide', 'TicketHold', { requestedByUserId: userId });
  if (!keys.has('ticket.costs.view')) {
    cannot('read', 'RepairTicket', [...COST_FIELDS]);
  }

  const ability = build();
  owners.set(ability, userId);
  garageLists.set(ability, limited ? [...garages] : null);
  return ability;
}
