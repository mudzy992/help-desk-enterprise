export type GroupMemberResponse = {
  readonly id: string;
  readonly userId: string;
  readonly displayName: string;
  readonly email: string;
  readonly createdAt: string;
};

export type { PrincipalInvalidationHook } from '../../common/principal-context/principal-context.types';

export type GroupResponse = {
  readonly id: string;
  readonly name: string;
  readonly key: string;
  readonly organizationalUnitId: string;
  readonly organizationalUnitPath: string;
  readonly isFallback: boolean;
  /** Paket 3.3: problem-management group. */
  readonly isProblemGroup: boolean;
  /** Paket 3.4: change advisory board. */
  readonly isCabGroup: boolean;
  readonly memberCount: number;
  readonly members: readonly GroupMemberResponse[];
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type MyGroupResponse = {
  readonly id: string;
  readonly name: string;
  readonly organizationalUnit: {
    readonly id: string;
    readonly name: string;
    readonly path: string;
  };
  readonly memberCount: number;
  /** Priority group > service > global (decision D2); NONE if none applies. */
  readonly effectiveAutoAssign: import('../../generated/prisma/enums').AutoAssignStrategy;
  readonly isFallback: boolean;
};

export type GroupListItemResponse = {
  readonly id: string;
  readonly name: string;
  readonly key: string;
  readonly organizationalUnitId: string;
  readonly organizationalUnitPath: string;
  readonly isFallback: boolean;
  /** Paket 3.3: problem-management group. */
  readonly isProblemGroup: boolean;
  /** Paket 3.4: change advisory board. */
  readonly isCabGroup: boolean;
  readonly memberCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type CreateGroupInput = {
  readonly name: string;
  readonly organizationalUnitId: string;
  readonly isFallback?: boolean;
  readonly isProblemGroup?: boolean;
  readonly isCabGroup?: boolean;
};

/**
 * W2.62 (`BA-groups-10`): an update answers with the resource **and** whether it
 * wrote anything. A request that changes nothing skips the transaction, the
 * audit entry, the `updatedAt` bump and the config-change event, and only the
 * caller can decide to say so on the wire.
 */
export type UpdateGroupOutcome = {
  readonly row: GroupResponse;
  readonly changed: boolean;
};

export type UpdateGroupInput = {
  readonly name?: string;
  readonly isFallback?: boolean;
  readonly isProblemGroup?: boolean;
  readonly isCabGroup?: boolean;
};

export type ListGroupsQuery = {
  readonly organizationalUnitId?: string;
  /** W2.61 (`BA-groups-09`): a page, not the table. */
  readonly take?: number;
  readonly cursor?: string;
};

export type ListGroupMembersQuery = {
  readonly take?: number;
  readonly cursor?: string;
};

export type ListMyGroupsQuery = {
  readonly scope?: MyGroupsScope;
  readonly take?: number;
  readonly cursor?: string;
};

/**
 * W2.61: `membership` is the literal reading of `/groups/mine`; `all` is the
 * SuperAdmin widening that used to happen implicitly and now has to be asked for.
 */
export type MyGroupsScope = 'membership' | 'all';

export type GroupListPage = {
  readonly items: readonly GroupListItemResponse[];
  readonly total: number;
  readonly take: number;
  readonly cursor: string | null;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
};

export type GroupMemberListPage = {
  readonly items: readonly GroupMemberResponse[];
  readonly total: number;
  readonly take: number;
  readonly cursor: string | null;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
};

export type MyGroupListPage = {
  readonly items: readonly MyGroupResponse[];
  readonly total: number;
  readonly take: number;
  readonly scope: MyGroupsScope;
  readonly cursor: string | null;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
};

export type GroupAuditContext = {
  readonly actorUserId: string | null;
  readonly requestId: string | null;
};
