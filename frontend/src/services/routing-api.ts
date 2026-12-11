import type { ChangeLogDiffChange } from "@/lib/change-log/change-log-diff-view";
import { apiRequest, apiRequestValidated } from "@/services/api";
import { parseRoutingCoveragePage } from "@/services/critical-api-parsers";

export type RoutingOutcome = "EXACT" | "PARENT_FALLBACK" | "UNROUTED";

export type UnroutedQueueDescriptor = {
  readonly enabled: boolean;
  readonly ownerRole: string;
};

export type RoutingResolution = {
  readonly outcome: RoutingOutcome;
  readonly originUnitId: string;
  readonly serviceId: string;
  readonly groupId: string | null;
  readonly matchedRuleId: string | null;
  readonly matchedOriginUnitId: string | null;
  readonly fallbackDepth: number;
  readonly fallbackPath: readonly string[];
  readonly unroutedQueue?: UnroutedQueueDescriptor | null;
};

export type RoutingServiceLifecycle = "DRAFT" | "ACTIVE" | "DEPRECATED";

export type RoutingCoverageItem = {
  readonly originUnitId: string;
  readonly originUnitPath: string;
  readonly serviceId: string;
  readonly serviceName: string;
  readonly serviceLifecycle: RoutingServiceLifecycle;
  readonly hasExactRule: boolean;
  readonly resolution: RoutingResolution;
};

export type RoutingCoveragePage = {
  readonly items: readonly RoutingCoverageItem[];
  readonly total: number;
  readonly take: number;
  readonly cursor: string | null;
  readonly nextCursor: string | null;
};

export type RoutingCoverageQuery = {
  readonly originUnitId?: string;
  readonly serviceId?: string;
  readonly includeInactive?: boolean;
  readonly take?: number;
  readonly cursor?: string;
};

export type RoutingRuleResponse = {
  readonly id: string;
  readonly originUnitId: string;
  readonly originUnitPath: string;
  readonly serviceId: string;
  readonly serviceName: string;
  readonly groupId: string;
  readonly groupName: string;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type RoutingHandlerGroup = {
  readonly id: string;
  readonly name: string;
};

export type CreateRoutingRuleInput = {
  readonly originUnitId: string;
  readonly serviceId: string;
  readonly groupId: string;
  readonly reason: string;
};

export function listRoutingHandlerGroups(): Promise<readonly RoutingHandlerGroup[]> {
  return apiRequest("/routing/groups");
}

export function listRoutingCoverage(
  query: RoutingCoverageQuery = {},
): Promise<RoutingCoveragePage> {
  const search = new URLSearchParams();
  if (query.originUnitId !== undefined) search.set("originUnitId", query.originUnitId);
  if (query.serviceId !== undefined) search.set("serviceId", query.serviceId);
  if (query.includeInactive !== undefined) {
    search.set("includeInactive", String(query.includeInactive));
  }
  if (query.take !== undefined) search.set("take", String(query.take));
  if (query.cursor !== undefined) search.set("cursor", query.cursor);
  const serialized = search.toString();
  const suffix = serialized.length === 0 ? "" : `?${serialized}`;
  return apiRequestValidated(`/routing/coverage${suffix}`, parseRoutingCoveragePage);
}

type RoutingRulePage = {
  readonly items: readonly RoutingRuleResponse[];
  readonly nextCursor: string | null;
};

export async function listRoutingRules(): Promise<readonly RoutingRuleResponse[]> {
  const items: RoutingRuleResponse[] = [];
  let cursor: string | null = null;
  do {
    const search = new URLSearchParams({ take: "100" });
    if (cursor !== null) search.set("cursor", cursor);
    const page = await apiRequest<RoutingRulePage>(`/routing/rules?${search.toString()}`);
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return items;
}

export function resolveRouting(
  originUnitId: string,
  serviceId: string,
): Promise<RoutingResolution> {
  const search = new URLSearchParams({ originUnitId, serviceId });
  return apiRequest(`/routing/resolve?${search.toString()}`);
}

export type UpdateRoutingRuleInput = {
  readonly originUnitId: string;
  readonly serviceId: string;
  readonly groupId: string;
  readonly reason: string;
  readonly expectedUpdatedAt: string;
};

export type DeleteRoutingRuleInput = {
  readonly originUnitId: string;
  readonly serviceId: string;
  readonly reason: string;
};

export type RoutingChangeLogEntry = {
  readonly id: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly reason: string;
  readonly actorUserId: string | null;
  readonly actorDisplayName: string | null;
  /**
   * W3.82 (`BA-clog-18`): who acted, as the server states it. The panel used to
   * read a null name as "unknown actor", which made a deleted account, a scheduler
   * run and a legacy row look alike.
   */
  readonly actorType: "system" | "user" | "unknown";
  readonly actorSubject: string | null;
  readonly actorDeleted: boolean;
  readonly actorLabelErased: boolean;
  readonly createdAt: string;
  /**
   * `null` when the row cannot be interpreted — written by a newer build, or JSON
   * that matches no diff version this build reads. An empty `changes` list means
   * "nothing changed" and is never used to stand in for "cannot be shown".
   */
  readonly diff: {
    readonly action: string;
    readonly changes: readonly ChangeLogDiffChange[];
  } | null;
  readonly diffStatus: "current" | "legacy" | "sealed" | "unsupported" | "invalid";
  /** Why the content was removed, for a `sealed` row. */
  readonly diffSealedReason: string | null;
  /**
   * W3.78 (`BA-clog-14`): the row's place in the total order (a decimal string,
   * because a `BIGINT` would lose precision as a JSON number), the request that
   * wrote it and the cause it names. `null` means the writer had none.
   */
  readonly sequence: string | null;
  readonly requestId: string | null;
  readonly causationId: string | null;
  readonly diffVersion: number | null;
  /** Entries the server refused to read; the panel says so instead of hiding them. */
  readonly diffDroppedEntries: number;
};

export type RoutingRuleDeleteImpact = {
  readonly ruleId: string;
  readonly originUnitId: string;
  readonly serviceId: string;
  readonly before: RoutingResolution;
  readonly after: RoutingResolution;
};

export function createRoutingRule(input: CreateRoutingRuleInput): Promise<unknown> {
  return apiRequest("/routing/rules", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateRoutingRule(
  ruleId: string,
  input: UpdateRoutingRuleInput,
): Promise<RoutingRuleResponse> {
  return apiRequest(`/routing/rules/${ruleId}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export function deleteRoutingRule(
  ruleId: string,
  input: DeleteRoutingRuleInput,
): Promise<RoutingRuleDeleteImpact> {
  return apiRequest(`/routing/rules/${ruleId}`, {
    method: "DELETE",
    body: JSON.stringify(input),
  });
}

export function getRoutingRuleDeleteImpact(ruleId: string): Promise<RoutingRuleDeleteImpact> {
  return apiRequest(`/routing/rules/${ruleId}/delete-impact`);
}

type RoutingChangeLogPage = {
  readonly items: readonly RoutingChangeLogEntry[];
  readonly nextCursor: string | null;
};

export async function listRoutingChanges(): Promise<readonly RoutingChangeLogEntry[]> {
  const items: RoutingChangeLogEntry[] = [];
  let cursor: string | null = null;
  do {
    const search = new URLSearchParams({ take: "100" });
    if (cursor !== null) search.set("cursor", cursor);
    const page = await apiRequest<RoutingChangeLogPage>(`/routing/changes?${search.toString()}`);
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return items;
}
