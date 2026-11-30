import { applyDecorators, SetMetadata } from '@nestjs/common';
import type { PermissionKey } from './authorization.constants';
import {
  AUTHORIZATION_PERMISSION_MATCH_MODE_KEY,
  AUTHORIZATION_REQUIRED_PERMISSIONS_KEY,
} from './authorization.constants';
import { assertKnownPermissionKeys } from './authorization-key-catalog';

/**
 * Requires any one listed permission (the backwards-compatible default).
 *
 * W2.55 (`BA-authorization-06`): the argument is `PermissionKey`, the union of the
 * catalog, so `@RequirePermissions('ticket.reed')` no longer compiles. The runtime
 * assertion covers the calls the compiler cannot check — a spread of a `string[]`,
 * a computed token, a cast — and fails at module load instead of producing a route
 * whose policy is silently wrong for everyone except SuperAdmin.
 */
export const RequirePermissions = (...permissionKeys: readonly PermissionKey[]) => {
  assertKnownPermissionKeys(permissionKeys, '@RequirePermissions');
  return applyDecorators(
    SetMetadata(AUTHORIZATION_REQUIRED_PERMISSIONS_KEY, permissionKeys),
    SetMetadata(AUTHORIZATION_PERMISSION_MATCH_MODE_KEY, 'any'),
  );
};
