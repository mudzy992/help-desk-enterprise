import { authorizationDecisionReasons } from './authorization-decision-reason';
import { unknownPermissionKeys, unknownRoleKeys } from './authorization-key-catalog';
import {
  globalOrganizationalUnitPermissionKeys,
  scopeAgnosticPermissionKeys,
} from './authorization.constants';
import { doesOrganizationalUnitScopeCover } from './does-organizational-unit-scope-cover';
import { doesServiceScopeCover } from './does-service-scope-cover';
import type {
  AuthorizationAccessDecision,
  AuthorizationAssignment,
  AuthorizationDecisionInput,
} from './authorization.types';

function hasInvalidRequirementTokens(tokens: readonly string[]): boolean {
  return tokens.some((token) => token.trim().length === 0);
}

/**
 * W2.55 (`BA-authorization-06`): a requirement token that the catalog does not
 * contain is a policy defect, not a policy. It is answered with a deny **before**
 * the SuperAdmin branch below, so the account that could fix the typo cannot be
 * the one account for which the typo stays invisible.
 */
function hasUnknownRequirementTokens(input: AuthorizationDecisionInput): boolean {
  return (
    unknownRoleKeys(input.requiredRoles).length > 0 ||
    unknownPermissionKeys(input.requiredPermissions).length > 0
  );
}

function deny(reason: AuthorizationAccessDecision['reason']): AuthorizationAccessDecision {
  return { allowed: false, reason };
}

function allow(reason: AuthorizationAccessDecision['reason']): AuthorizationAccessDecision {
  return { allowed: true, reason };
}

function doesAssignmentGrant(
  assignment: AuthorizationAssignment,
  input: AuthorizationDecisionInput,
): boolean {
  if (assignment.roleKey.trim().length === 0) {
    return false;
  }
  if (input.requiredRoles.length > 0 && !input.requiredRoles.includes(assignment.roleKey)) {
    return false;
  }
  const grantedRequiredPermissions = input.requiredPermissions.filter((permissionKey) =>
    assignment.permissionKeys.includes(permissionKey),
  );
  if (input.requiredPermissions.length > 0) {
    const permissionMatchMode = input.permissionMatchMode ?? 'any';
    const grantsRequiredPermissions =
      permissionMatchMode === 'all'
        ? grantedRequiredPermissions.length === input.requiredPermissions.length
        : grantedRequiredPermissions.length > 0;
    if (!grantsRequiredPermissions) {
      return false;
    }
  }
  const scopeAgnostic =
    grantedRequiredPermissions.length > 0 &&
    grantedRequiredPermissions.every((permissionKey) =>
      scopeAgnosticPermissionKeys.includes(permissionKey),
    );
  const globalOrganizationalUnitGrant =
    assignment.organizationalUnitId === null &&
    assignment.organizationalUnitPath === null &&
    assignment.serviceId === null &&
    grantedRequiredPermissions.length > 0 &&
    (input.permissionMatchMode === 'all'
      ? input.requiredPermissions.every((permissionKey) =>
          globalOrganizationalUnitPermissionKeys.includes(permissionKey),
        )
      : grantedRequiredPermissions.every((permissionKey) =>
          globalOrganizationalUnitPermissionKeys.includes(permissionKey),
        ));
  if (input.requireOrganizationalUnitScope) {
    if (
      !globalOrganizationalUnitGrant &&
      !doesOrganizationalUnitScopeCover({
        assignedPath: assignment.organizationalUnitPath,
        requestedPath: input.organizationalUnitPath,
      })
    ) {
      return false;
    }
  } else if (
    input.requiredPermissions.length > 0 &&
    assignment.organizationalUnitId !== null &&
    !scopeAgnostic
  ) {
    return false;
  }
  if (input.requireServiceScope) {
    if (
      !doesServiceScopeCover({
        assignedServiceId: assignment.serviceId,
        requestedServiceId: input.serviceId,
      })
    ) {
      return false;
    }
  } else if (
    input.requiredPermissions.length > 0 &&
    assignment.serviceId !== null &&
    !scopeAgnostic
  ) {
    return false;
  }
  return true;
}

export function decideAuthorizationAccess(
  input: AuthorizationDecisionInput,
): AuthorizationAccessDecision {
  if (input.context === null || input.context.subjectId.trim().length === 0) {
    return deny(authorizationDecisionReasons.missingAuthorizationContext);
  }
  if (
    hasInvalidRequirementTokens(input.requiredRoles) ||
    hasInvalidRequirementTokens(input.requiredPermissions)
  ) {
    return deny(authorizationDecisionReasons.invalidRequirementTokens);
  }
  // Fail-closed and before the SuperAdmin bypass: an unknown token never grants.
  if (hasUnknownRequirementTokens(input)) {
    return deny(authorizationDecisionReasons.unknownRequirementTokens);
  }
  const hasRoleOrPermissionRequirement =
    input.requiredRoles.length > 0 || input.requiredPermissions.length > 0;
  if (!hasRoleOrPermissionRequirement && !input.requireOrganizationalUnitScope) {
    return deny(authorizationDecisionReasons.missingAuthorizationRequirement);
  }
  if (input.requireOrganizationalUnitScope) {
    if (
      input.organizationalUnitId === null ||
      input.organizationalUnitId.trim().length === 0 ||
      input.organizationalUnitPath === null ||
      input.organizationalUnitPath.trim().length === 0
    ) {
      return deny(authorizationDecisionReasons.missingOrganizationalUnitScope);
    }
  }
  if (input.requireServiceScope) {
    if (input.serviceId === null || input.serviceId.trim().length === 0) {
      return deny(authorizationDecisionReasons.missingServiceScope);
    }
  }
  if (input.context.isSuperAdmin) {
    if (!input.context.isLocalOnly) {
      return deny(authorizationDecisionReasons.superAdminNotLocalOnly);
    }
    return allow(authorizationDecisionReasons.superAdminAllowed);
  }
  const grants = input.context.assignments.some((assignment) =>
    doesAssignmentGrant(assignment, input),
  );
  return grants
    ? allow(authorizationDecisionReasons.assignmentAllowed)
    : deny(authorizationDecisionReasons.noMatchingAssignment);
}

export function evaluateAuthorizationAccess(input: AuthorizationDecisionInput): boolean {
  return decideAuthorizationAccess(input).allowed;
}
