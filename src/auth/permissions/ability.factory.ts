import { Ability, AbilityBuilder } from '@casl/ability';
import { createPrismaAbility, PrismaQuery, Subjects } from '@casl/prisma';
import type {
  IssueCategory,
  KnowledgeEntry,
  KnowledgeSuggestion,
  RepairTicket,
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
  | 'removeAny';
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
    }>
  | 'Permission';

export type AppAbility = Ability<[AppAction, AppSubjects], PrismaQuery>;

export const COST_FIELDS = ['partsCost', 'laborCost', 'totalCost'] as const;

/** Whether the caller holds ticket.costs.view, for money outside a ticket (spec 0013, AC-5). */
export function canViewCosts(ability: AppAbility): boolean {
  return ability.can('ticket.costs.view', 'Permission');
}

const owners = new WeakMap<AppAbility, string>();

/** Whose ability this is, for reads that show the caller their own figures (spec 0039, AC-16). */
export function abilityUserId(ability: AppAbility): string | null {
  return owners.get(ability) ?? null;
}

/**
 * Builds one caller's ability from their granted keys. Built per request and never shared,
 * because the ownership conditions carry the caller's own id (AC-9).
 */
export function buildAbility(
  userId: string,
  keys: ReadonlySet<PermissionKey>,
): AppAbility {
  const { can, cannot, build } = new AbilityBuilder<AppAbility>(
    createPrismaAbility,
  );
  const mine = {
    assignments: { some: { mechanic: { is: { authUserId: userId } } } },
  };

  for (const key of keys) {
    // The flag @RequirePermission checks
    can(key, 'Permission');

    switch (key) {
      case 'ticket.view':
        can('read', 'RepairTicket', mine);
        break;
      case 'ticket.view_all':
        can('read', 'RepairTicket');
        break;
      case 'ticket.create':
        can('create', 'RepairTicket');
        break;
      case 'ticket.work':
        can('work', 'RepairTicket', mine);
        // Spec 0034, AC-7: only the person who asked withdraws a transfer request
        can('withdraw', 'TransferRequest', { requestedByUserId: userId });
        break;
      case 'ticket.administer':
        can('administer', 'RepairTicket');
        break;
      case 'ticket.verify':
        can('verify', 'RepairTicket');
        break;
      case 'ticket.costs.edit':
        can('editCosts', 'RepairTicket');
        break;
      case 'ticket.assign':
        // Spec 0016, AC-16: a global right, like administer; not per assignment
        can('assign', 'RepairTicket');
        // Spec 0034, AC-5: deciding a transfer is assigning (the own request rule is below)
        can('decide', 'TransferRequest');
        break;
      case 'ticket.edit':
        // Spec 0019, AC-1: a global right like assign; the service also checks read on the ticket
        can('edit', 'RepairTicket');
        break;
      case 'ticket.due_date.edit':
        // Spec 0030, AC-8: a global right like edit; the service also checks read on the ticket
        can('editDueDate', 'RepairTicket');
        break;
      case 'ticket.unlock':
        can('unlock', 'RepairTicket');
        break;
      case 'ticket.status.override':
        // Spec 0033, AC-1: a global right like unlock; the service also checks read on the ticket
        can('overrideStatus', 'RepairTicket');
        break;
      case 'ticket.checklist.edit':
        // Spec 0023, AC-1: on any ticket with ticket.view_all, else only on assigned ones
        if (keys.has('ticket.view_all')) can('editChecklist', 'RepairTicket');
        else can('editChecklist', 'RepairTicket', mine);
        break;
      case 'ticket.files.add':
        // Spec 0017, AC-15: everywhere the caller sees every ticket, else on their assigned ones
        if (keys.has('ticket.view_all')) can('addFiles', 'RepairTicket');
        else can('addFiles', 'RepairTicket', mine);
        break;
      case 'ticket.documents.add':
        // Spec 0017, AC-15: no condition; the 404 visibility check bounds it to tickets the
        // caller can see. Documents also need ticket.costs.view, checked per kind
        can('addDocuments', 'RepairTicket');
        break;
      case 'ticket.files.remove_any':
        can('removeAny', 'RepairTicket');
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
  if (!keys.has('ticket.costs.view')) {
    cannot('read', 'RepairTicket', [...COST_FIELDS]);
  }

  const ability = build();
  owners.set(ability, userId);
  return ability;
}
