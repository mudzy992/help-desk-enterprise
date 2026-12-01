import type { OrganizationalUnitDeleteBlocker, OrganizationalUnitDeleteBlockerKind } from './organizational-unit-delete.types';

export type OrganizationalUnitErrorCode =
  | 'NOT_FOUND'
  | 'USER_NOT_FOUND'
  | 'INVALID_NAME'
  | 'INVALID_DISTINGUISHED_NAME'
  | 'DISTINGUISHED_NAME_PARENT_MISMATCH'
  | 'INVALID_PARENT'
  | 'SELF_PARENT'
  | 'CIRCULAR_HIERARCHY'
  | 'DUPLICATE_DISTINGUISHED_NAME'
  | 'DUPLICATE_OU_PATH'
  | 'HAS_CHILDREN'
  | 'HAS_MAPPED_USERS'
  | 'HAS_GROUPS'
  | 'HAS_ASSETS'
  | 'HAS_CHANGE_REQUESTS'
  | 'HAS_KNOWLEDGE_ARTICLES'
  | 'HAS_PROBLEMS'
  | 'HAS_ROUTING_RULES'
  | 'HAS_SLA_RULES'
  | 'HAS_REPORT_SCHEDULES'
  | 'HAS_TICKETS'
  | 'RESOURCE_IN_USE'
  | 'LAST_SUPER_ADMIN_REQUIRED'
  /** W2.9: the actor does not hold `organizationalUnit.manage` in this scope. */
  | 'FORBIDDEN'
  /**
   * W2.37c: an edit without an explicit DN derives `OU=<name>` under the parent,
   * so the tree needs a namespace (`DC=…`) to hang it on. A tree without a single
   * `DC` root cannot answer where the unit belongs; guessing would create a
   * second namespace, exactly the drift the catalogue mirror suffered from.
   */
  | 'DIRECTORY_NAMESPACE_UNKNOWN'
  /**
   * W2.59 (`BA-organizational-units-03`): the hierarchy was rewritten by another
   * writer between the read this edit was computed from and the moment the write
   * could be serialized. The request is refused instead of applied on top of a
   * stale snapshot (which is how a parent/path/DN mixture that never existed in
   * a single state could be produced).
   */
  | 'STALE_HIERARCHY_SNAPSHOT'
  /**
   * W2.63 (`BA-organizational-units-08`): the tree read would assemble more
   * units than `organizationalUnitLimits.maximumTreeNodes`. Refused instead of
   * being answered from an unbounded result set.
   */
  | 'TREE_TOO_LARGE'
  /**
   * W2.63 (`BA-organizational-units-08`): a rename/reparent would rewrite more
   * descendants than `organizationalUnitLimits.maximumSubtreeRewriteNodes` in
   * one transaction, holding the hierarchy lock for a write of unknown length.
   */
  | 'SUBTREE_TOO_LARGE';

export function organizationalUnitDeleteErrorCode(
  kind: OrganizationalUnitDeleteBlockerKind,
): OrganizationalUnitErrorCode {
  switch (kind) {
    case 'children':
    case 'directoryChildren':
      return 'HAS_CHILDREN';
    case 'mappedUsers':
    case 'directoryUsers':
      return 'HAS_MAPPED_USERS';
    case 'groups':
    case 'directoryGroups':
      return 'HAS_GROUPS';
    case 'assets':
    case 'assetContracts':
    case 'softwareLicenses':
    case 'assetSignatories':
      return 'HAS_ASSETS';
    case 'changeRequests':
      return 'HAS_CHANGE_REQUESTS';
    case 'knowledgeArticles':
    case 'knowledgeInterceptResolutions':
      return 'HAS_KNOWLEDGE_ARTICLES';
    case 'problems':
      return 'HAS_PROBLEMS';
    case 'routingRules':
      return 'HAS_ROUTING_RULES';
    case 'slaRules':
      return 'HAS_SLA_RULES';
    case 'reportSchedules':
      return 'HAS_REPORT_SCHEDULES';
    case 'tickets':
      return 'HAS_TICKETS';
  }
}

export class OrganizationalUnitError extends Error {
  constructor(
    readonly code: OrganizationalUnitErrorCode,
    message: string = code,
    readonly blockers: readonly OrganizationalUnitDeleteBlocker[] = [],
  ) {
    super(message);
    this.name = 'OrganizationalUnitError';
  }
}
