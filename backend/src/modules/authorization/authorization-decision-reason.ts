export const authorizationDecisionReasons = {
  missingPrincipal: 'MISSING_PRINCIPAL',
  missingAuthorizationContext: 'MISSING_AUTHORIZATION_CONTEXT',
  invalidRequirementTokens: 'INVALID_REQUIREMENT_TOKENS',
  /**
   * W2.55 (`BA-authorization-06`): a requirement names a role or permission that
   * is not in the catalog. Distinct from `INVALID_REQUIREMENT_TOKENS` (blank
   * token) because the fix is different: the token has to be spelled correctly,
   * not removed.
   */
  unknownRequirementTokens: 'UNKNOWN_REQUIREMENT_TOKENS',
  missingAuthorizationRequirement: 'MISSING_AUTHORIZATION_REQUIREMENT',
  missingOrganizationalUnitScope: 'MISSING_ORGANIZATIONAL_UNIT_SCOPE',
  unknownOrganizationalUnit: 'UNKNOWN_ORGANIZATIONAL_UNIT',
  missingServiceScope: 'MISSING_SERVICE_SCOPE',
  unknownService: 'UNKNOWN_SERVICE',
  superAdminNotLocalOnly: 'SUPER_ADMIN_NOT_LOCAL_ONLY',
  superAdminAllowed: 'SUPER_ADMIN_ALLOWED',
  assignmentAllowed: 'ASSIGNMENT_ALLOWED',
  noMatchingAssignment: 'NO_MATCHING_ASSIGNMENT',
} as const;

export type AuthorizationDecisionReason =
  (typeof authorizationDecisionReasons)[keyof typeof authorizationDecisionReasons];
