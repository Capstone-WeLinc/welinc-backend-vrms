import { ForbiddenException } from '@nestjs/common';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { RoleCode } from '../../auth/roles';

export type JwtUser = {
  sub: string;
  email: string;
  name: string;
  roles: { role: RoleCode; system: string }[];
  system: string;
};

/**
 * knowledge.edit (spec 0011, AC-13): sees drafts, inactive entries, typical costs and recent
 * tickets. A knowledge.view reader never does.
 */
export function editsKnowledge(ability: AppAbility) {
  return ability.can('edit', 'KnowledgeEntry');
}

/** Spec 0044, AC-44: changing what is live needs knowledge.edit and knowledge.publish. */
export function publishesKnowledge(ability: AppAbility) {
  return editsKnowledge(ability) && ability.can('publish', 'KnowledgeEntry');
}

export function assertPublishes(ability: AppAbility) {
  if (!publishesKnowledge(ability)) {
    throw new ForbiddenException("You can't publish guides.");
  }
}

/** Spec 0044, AC-23: part costs show to editors and to whoever edits ticket costs. */
export function seesPartCosts(ability: AppAbility) {
  return editsKnowledge(ability) || ability.can('editCosts', 'RepairTicket');
}
