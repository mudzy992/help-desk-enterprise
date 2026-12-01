import { apiRequest } from "@/services/api";

export type GroupMemberResponse = {
  readonly id: string;
  readonly userId: string;
  readonly displayName: string;
  readonly email: string;
  readonly createdAt: string;
};

export type GroupListItemResponse = {
  readonly id: string;
  readonly name: string;
  readonly key: string;
  readonly organizationalUnitId: string;
  readonly organizationalUnitPath: string;
  readonly isFallback: boolean;
  readonly isProblemGroup: boolean;
  /** Paket 3.4: CAB groups vote on changes. */
  readonly isCabGroup: boolean;
  readonly memberCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type GroupResponse = GroupListItemResponse & {
  readonly members: readonly GroupMemberResponse[];
};

export type AutoAssignStrategy = "NONE" | "LEAST_BUSY" | "ROUND_ROBIN";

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
  readonly effectiveAutoAssign: AutoAssignStrategy;
  readonly isFallback: boolean;
};

export type CreateGroupInput = {
  readonly name: string;
  readonly organizationalUnitId: string;
  readonly isFallback?: boolean;
  readonly isProblemGroup?: boolean;
  readonly isCabGroup?: boolean;
};

export type UpdateGroupInput = {
  readonly name?: string;
  readonly isFallback?: boolean;
  readonly isProblemGroup?: boolean;
  readonly isCabGroup?: boolean;
};

/**
 * W2.61 (`BA-groups-09`): `GET /groups` is a page. `total` is the scoped count,
 * `hasMore`/`nextCursor` are the only way past the page — the server never sends
 * the whole table.
 */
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

/** W2.61: `membership` is the literal question; `all` is a SuperAdmin widening. */
export type MyGroupsScope = "membership" | "all";

export type MyGroupListPage = {
  readonly items: readonly MyGroupResponse[];
  readonly total: number;
  readonly take: number;
  readonly scope: MyGroupsScope;
  readonly cursor: string | null;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
};

export const groupListPageSize = 50;
/**
 * Same convention as the service catalog: a screen that needs "all of them"
 * walks pages up to a stated ceiling and then fails loudly, instead of quietly
 * rendering a truncated list as if it were complete.
 */
export const groupListMaximumAggregatePages = 10;

export function listGroupPage(
  query: {
    readonly organizationalUnitId?: string;
    readonly take?: number;
    readonly cursor?: string | null;
  } = {},
): Promise<GroupListPage> {
  const params = new URLSearchParams();
  if (query.organizationalUnitId !== undefined && query.organizationalUnitId.length > 0) {
    params.set("organizationalUnitId", query.organizationalUnitId);
  }
  if (query.take !== undefined) params.set("take", String(query.take));
  if (query.cursor !== undefined && query.cursor !== null) params.set("cursor", query.cursor);
  const search = params.toString();
  return apiRequest(search.length === 0 ? "/groups" : `/groups?${search}`);
}

export async function collectGroupPages(
  loadPage: (query: {
    readonly organizationalUnitId?: string;
    readonly take?: number;
    readonly cursor?: string | null;
  }) => Promise<GroupListPage>,
  filters: { readonly organizationalUnitId?: string } = {},
): Promise<readonly GroupListItemResponse[]> {
  const items: GroupListItemResponse[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  for (let pageNumber = 0; pageNumber < groupListMaximumAggregatePages; pageNumber += 1) {
    const page = await loadPage({ ...filters, take: groupListPageSize, cursor });
    items.push(...page.items);
    if (!page.hasMore) return items;
    const nextCursor = page.nextCursor;
    if (nextCursor === null || seenCursors.has(nextCursor) || page.items.length === 0) {
      throw new Error("INVALID_GROUP_LIST_PAGINATION");
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  throw new Error(
    `GROUP_LIST_LIMIT_EXCEEDED: more than ${
      groupListMaximumAggregatePages * groupListPageSize
    } groups; use the paginated screen or filter by organizational unit`,
  );
}

export function listGroups(
  organizationalUnitId?: string,
): Promise<readonly GroupListItemResponse[]> {
  return collectGroupPages(listGroupPage, {
    ...(organizationalUnitId === undefined ? {} : { organizationalUnitId }),
  });
}

/** W2.61: the detail carries only a preview; this walks the rest, a page at a time. */
export function listGroupMembersPage(
  groupId: string,
  query: { readonly take?: number; readonly cursor?: string | null } = {},
): Promise<GroupMemberListPage> {
  const params = new URLSearchParams();
  if (query.take !== undefined) params.set("take", String(query.take));
  if (query.cursor !== undefined && query.cursor !== null) params.set("cursor", query.cursor);
  const search = params.toString();
  const path = `/groups/${groupId}/members`;
  return apiRequest(search.length === 0 ? path : `${path}?${search}`);
}

/**
 * The groups the caller belongs to (SuperAdmin: every group), each with the
 * auto-assign strategy that actually applies to it. Unlike `GET /groups`,
 * this is not admin-only — it's how an agent reads their own memberships
 * (INB-01/INB-02).
 */
export function listMyGroupsPage(
  query: {
    readonly scope?: MyGroupsScope;
    readonly take?: number;
    readonly cursor?: string | null;
  } = {},
): Promise<MyGroupListPage> {
  const params = new URLSearchParams();
  if (query.scope !== undefined) params.set("scope", query.scope);
  if (query.take !== undefined) params.set("take", String(query.take));
  if (query.cursor !== undefined && query.cursor !== null) params.set("cursor", query.cursor);
  const search = params.toString();
  return apiRequest(search.length === 0 ? "/groups/mine" : `/groups/mine?${search}`);
}

/**
 * The memberships of the caller, aggregated over pages. `scope` is explicit:
 * `membership` answers "my groups", `all` is the SuperAdmin widening (the server
 * refuses it for everyone else).
 */
export async function listMyGroups(
  query: { readonly scope?: MyGroupsScope } = {},
): Promise<readonly MyGroupResponse[]> {
  const scope = query.scope ?? "membership";
  const items: MyGroupResponse[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  for (let pageNumber = 0; pageNumber < groupListMaximumAggregatePages; pageNumber += 1) {
    const page = await listMyGroupsPage({ scope, take: groupListPageSize, cursor });
    items.push(...page.items);
    if (!page.hasMore) return items;
    const nextCursor = page.nextCursor;
    if (nextCursor === null || seenCursors.has(nextCursor) || page.items.length === 0) {
      throw new Error("INVALID_MY_GROUPS_PAGINATION");
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  throw new Error(
    `MY_GROUPS_LIMIT_EXCEEDED: more than ${
      groupListMaximumAggregatePages * groupListPageSize
    } groups; use the paginated screen`,
  );
}

export function getGroup(groupId: string): Promise<GroupResponse> {
  return apiRequest(`/groups/${groupId}`);
}

export function createGroup(input: CreateGroupInput): Promise<GroupResponse> {
  return apiRequest("/groups", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateGroup(groupId: string, input: UpdateGroupInput): Promise<GroupResponse> {
  return apiRequest(`/groups/${groupId}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

/**
 * W2.12 (`BA-groups-01`): what deleting this group would block, detach or
 * cascade. The server computes it with the same inventory the delete enforces,
 * so the dialog and the eventual 409 always agree.
 */
export type GroupDeleteDependency = {
  readonly kind: string;
  readonly count: number;
};

export type GroupDeleteImpactResponse = {
  readonly blockers: readonly GroupDeleteDependency[];
  readonly detached: readonly GroupDeleteDependency[];
  readonly cascaded: readonly GroupDeleteDependency[];
};

export function getGroupDeleteImpact(groupId: string): Promise<GroupDeleteImpactResponse> {
  return apiRequest(`/groups/${groupId}/delete-impact`);
}

export function deleteGroup(groupId: string): Promise<void> {
  return apiRequest(`/groups/${groupId}`, { method: "DELETE" });
}

export function addGroupMember(groupId: string, userId: string): Promise<GroupResponse> {
  return apiRequest(`/groups/${groupId}/members/${userId}`, { method: "POST" });
}

export function removeGroupMember(groupId: string, userId: string): Promise<GroupResponse> {
  return apiRequest(`/groups/${groupId}/members/${userId}`, {
    method: "DELETE",
  });
}
