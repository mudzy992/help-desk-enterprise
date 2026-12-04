import { authenticationConstants } from '../authentication/authentication.constants';
import {
  readPrincipalContext,
  type AuthenticatedHttpRequest,
} from '../authentication/authenticated-request';

/**
 * W3.30 (`BA-config-versioning-03`): break-glass activation is not something a
 * scoped settings writer can do for themselves. The role is read from the principal
 * context the guard chain already loaded, so this adds no query and cannot disagree
 * with what authorization decided.
 */
export function callerIsSuperAdmin(request: AuthenticatedHttpRequest): boolean {
  const roles = readPrincipalContext(request)?.roleKeys ?? [];
  return roles.includes(authenticationConstants.superAdminRoleKey);
}
