import { SetMetadata } from '@nestjs/common';
import type { AuthorizationRoleKey } from './authorization.constants';
import { AUTHORIZATION_REQUIRED_ROLES_KEY } from './authorization.constants';
import { assertKnownRoleKeys } from './authorization-key-catalog';

/**
 * W2.55 (`BA-authorization-06`): roles are the same contract as permissions —
 * `AuthorizationRoleKey` at compile time, catalog membership at module load.
 */
export const RequireRoles = (...roleKeys: readonly AuthorizationRoleKey[]) => {
  assertKnownRoleKeys(roleKeys, '@RequireRoles');
  return SetMetadata(AUTHORIZATION_REQUIRED_ROLES_KEY, roleKeys);
};
