import type { OrganizationalUnitPrincipalCommit } from './organizational-unit-principal-invalidation';

export type OrganizationalUnitDeleteBlockerKind =
  | 'children'
  | 'mappedUsers'
  | 'groups'
  | 'assets'
  | 'assetContracts'
  | 'softwareLicenses'
  | 'assetSignatories'
  | 'changeRequests'
  | 'knowledgeArticles'
  | 'knowledgeInterceptResolutions'
  | 'problems'
  | 'routingRules'
  | 'slaRules'
  | 'reportSchedules'
  | 'tickets'
  | 'directoryChildren'
  | 'directoryUsers'
  | 'directoryGroups';

export type OrganizationalUnitDeleteBlocker = {
  readonly kind: OrganizationalUnitDeleteBlockerKind;
  readonly count: number;
};

export type OrganizationalUnitDeleteWarning = {
  readonly code: 'ROLE_ASSIGNMENTS_REMOVED';
  readonly count: number;
};

export type OrganizationalUnitDeleteResponse = {
  readonly warnings: readonly OrganizationalUnitDeleteWarning[];
};

export type OrganizationalUnitDeleteOutcome = OrganizationalUnitDeleteResponse & {
  /** Internal invalidation targets; never returned from an HTTP response. */
  readonly affectedUserIds: readonly string[];
  /**
   * W2.60 (`BA-organizational-units-05`): the `authzVersion` this transaction
   * committed for each affected user. The caller only *publishes* them — the
   * fence they carry is already in force, and the outbox owns delivery.
   */
  readonly committedPrincipals: readonly OrganizationalUnitPrincipalCommit[];
};

export type OrganizationalUnitAuditContext = {
  readonly actorUserId: string | null;
  readonly requestId: string | null;
};
