import type { routingOutcomes } from './routing.constants';
import type { ChangeLogDiffPayload } from '../change-log/change-log.types';
import type { ChangeLogDiffReadStatus } from '../change-log/parse-persisted-change-log-diff';

export type RoutingOutcome =
  (typeof routingOutcomes)[keyof typeof routingOutcomes];

export type RoutingConfiguration = {
  readonly unroutedQueueEnabled: boolean;
  readonly unroutedQueueOwnerRole: string;
  readonly requireCoverage: boolean;
};

export type RoutingRuleRecord = {
  readonly id: string;
  readonly originUnitId: string;
  readonly serviceId: string;
  readonly groupId: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

export type CreateRoutingRuleInput = {
  readonly originUnitId: string;
  readonly serviceId: string;
  readonly groupId: string;
  readonly reason: string;
};

export type UpdateRoutingRuleInput = {
  readonly groupId: string;
  readonly reason: string;
  readonly expectedUpdatedAt: string;
};

export type RoutingMutationContext = {
  readonly actorUserId: string | null;
};

export type RoutingChangeLogResponse = {
  readonly id: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly reason: string;
  readonly actorUserId: string | null;
  readonly actorDisplayName: string | null;
  /** W3.73 (`BA-clog-09`): name at write time; `unknown` for rows older than the snapshot. */
  readonly actorType: 'system' | 'user' | 'unknown';
  readonly actorSubject: string | null;
  readonly actorDeleted: boolean;
  readonly actorLabelErased: boolean;
  readonly createdAt: string;
  /**
   * W3.75 (`BA-clog-11`): `null` when the row cannot be interpreted — a diff
   * written by a newer build, or JSON that matches no version this build reads.
   * An empty `changes` list means "nothing changed" and is never used for that.
   */
  readonly diff: ChangeLogDiffPayload | null;
  readonly diffStatus: ChangeLogDiffReadStatus;
  /** Why the content was removed, for a `sealed` row (`BA-clog-12`). */
  readonly diffSealedReason: string | null;
  readonly diffVersion: number | null;
  readonly diffDroppedEntries: number;
  /**
   * W3.78 (`BA-clog-14`): the row's place in the total order (decimal string —
   * `BIGINT` would lose precision as a JSON number), the request that wrote it and
   * the cause it names. `null` means the writer had none, not "unknown later".
   */
  readonly sequence: string | null;
  readonly requestId: string | null;
  readonly causationId: string | null;
};

export type RoutingListQuery = {
  readonly take?: number;
  readonly cursor?: string;
};

export type ListRoutingRulesQuery = RoutingListQuery & {
  readonly originUnitId?: string;
  readonly serviceId?: string;
};

export type RoutingPage<T> = {
  readonly items: readonly T[];
  readonly total: number;
  readonly take: number;
  readonly cursor: string | null;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
};

export type RoutingRulePage = RoutingPage<RoutingRuleResponse>;
export type RoutingChangeLogPage = RoutingPage<RoutingChangeLogResponse>;

export type ResolveRoutingInput = {
  readonly originUnitId: string;
  readonly serviceId: string;
};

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
  readonly unroutedQueue: UnroutedQueueDescriptor | null;
};

export type RoutingHandlerGroupResponse = {
  readonly id: string;
  readonly name: string;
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

export type RoutingServiceLifecycle = 'DRAFT' | 'ACTIVE' | 'DEPRECATED';

export type RoutingCoverageItem = {
  readonly originUnitId: string;
  readonly originUnitPath: string;
  readonly serviceId: string;
  readonly serviceName: string;
  readonly serviceLifecycle: RoutingServiceLifecycle;
  readonly hasExactRule: boolean;
  readonly resolution: RoutingResolution;
};

/** A cursor page of complete service rows; `total` counts matching services. */
export type RoutingCoveragePage = {
  readonly items: readonly RoutingCoverageItem[];
  readonly total: number;
  readonly take: number;
  readonly cursor: string | null;
  readonly nextCursor: string | null;
  readonly resourceBudget: {
    readonly maximumItems: number;
    readonly maximumBytes: number;
    readonly maximumDurationMs: number;
    readonly itemCount: number;
    readonly estimatedBytes: number;
    readonly limited: boolean;
  };
};

export type RoutingCoverageQuery = {
  readonly originUnitId?: string;
  readonly serviceId?: string;
  readonly includeInactive?: boolean;
  readonly take?: number;
  /** Opaque cursor returned by the previous page. */
  readonly cursor?: string;
};

export type OrganizationalUnitAncestor = {
  readonly id: string;
  readonly parentId: string | null;
  readonly ouPath: string;
};
