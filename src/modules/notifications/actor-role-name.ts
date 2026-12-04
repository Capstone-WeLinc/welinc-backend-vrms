import {
  CUSTOM_ROLE_PREFIX,
  isCustomRole,
  widestRole,
} from '../../auth/permissions/widest-role';

/**
 * The name a notification gives a person who acted: their VRMS role in words, never their name.
 * `CHIEF_MECHANIC` is "Chief Mechanic", a custom code drops its `C_` prefix, and several roles
 * give the widest one, as in the audit trail. The API and the seed both read this.
 */
export function actorRoleName(
  roles: readonly string[],
  weights?: ReadonlyMap<string, number>,
): string {
  const code = widestRole(roles, weights);
  if (!code) return 'A VRMS user';
  return (isCustomRole(code) ? code.slice(CUSTOM_ROLE_PREFIX.length) : code)
    .split('_')
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}
