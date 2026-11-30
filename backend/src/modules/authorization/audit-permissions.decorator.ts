import { SetMetadata } from '@nestjs/common';
import type { PermissionKey } from './authorization.constants';
import { AUTHORIZATION_AUDIT_PERMISSIONS_KEY } from './authorization.constants';
import { assertKnownPermissionKeys } from './authorization-key-catalog';

/**
 * Adds a permission enforced by a resource-filtering service to a SuperAdmin
 * bypass audit record without turning a collection endpoint into a global
 * permission check. The service must still enforce the permission per resource.
 *
 * W2.55 (`BA-authorization-06`): typed and validated like every other policy
 * token — this one is the easiest to get wrong, because a typo here would not
 * deny anyone; it would only produce an audit record naming a permission that
 * does not exist.
 */
export const AuditPermissions = (...permissionKeys: readonly PermissionKey[]) => {
  assertKnownPermissionKeys(permissionKeys, '@AuditPermissions');
  return SetMetadata(AUTHORIZATION_AUDIT_PERMISSIONS_KEY, permissionKeys);
};
