import type {
  ConfigVersionStatus,
  ResponseTemplateKind,
  TicketPriority,
} from '../../generated/prisma/enums';
import type { JsonValue } from '../change-log/change-log.types';
import type { SettingValue } from '../settings/settings.types';

export type ConfigVersioningConfiguration = {
  readonly enabled: boolean;
  readonly allowRollback: boolean;
  readonly validationEnabled: boolean;
  readonly blockActivationOnError: boolean;
  readonly shadowModeEnabled: boolean;
  /**
   * W3.64 (`BA-config-versioning-12`): shadow mode can be a report or a gate. When
   * this is on, an activation must carry an **accepted** shadow run for exactly the
   * snapshot it is about to write; when it is off, a run is recorded but does not
   * block. Default off: turning a report into a gate must be a decision, not a
   * deployment surprise.
   */
  readonly shadowRequireAcceptedRun: boolean;
  /** Fraction of sampled tickets that may resolve differently (0..1). */
  readonly shadowMaxMismatchRatio: number;
  /**
   * W3.91 (`BA-config-versioning-18'`): share of the window's distinct
   * `originUnit|service|priority` combinations the sample must reach for a run to
   * count as evidence. `0` reports coverage without gating on it (default).
   */
  readonly shadowMinCoverageRatio: number;
  readonly scopes: readonly string[];
};

export type ConfigValidationIssue = {
  readonly code: string;
  readonly path: string;
  readonly message: string;
};

export type ConfigRoutingRuleSnapshot = {
  readonly id: string;
  readonly originUnitId: string;
  readonly serviceId: string;
  readonly groupId: string;
};

export type ConfigOrganizationalUnitSnapshot = {
  readonly id: string;
  readonly parentId: string | null;
  readonly ouPath: string;
};

export type ConfigServiceSnapshot = {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly categoryId: string;
  readonly lifecycle: string;
  readonly availability: string;
  readonly classification: string;
  readonly requiresApproval: boolean;
  readonly isConfidentialDefault: boolean;
  readonly autoAssignStrategy: string;
  readonly slaProfileId: string | null;
  readonly policyPackId: string | null;
};

export type ConfigFormVersionSnapshot = {
  readonly id: string;
  readonly serviceId: string;
  readonly version: number;
  readonly schema: JsonValue;
  readonly status: string;
};

export type ConfigSlaCalendarSnapshot = {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly timezone: string;
  readonly weeklyHours: JsonValue;
  readonly isActive: boolean;
  readonly holidays: readonly { readonly date: string; readonly name: string }[];
};

export type ConfigSlaProfileSnapshot = {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly description: string | null;
  readonly calendarId: string;
  readonly isActive: boolean;
};

export type ConfigSlaRuleSnapshot = {
  readonly id: string;
  readonly slaProfileId: string;
  readonly priority: TicketPriority;
  readonly responseMinutes: number;
  readonly resolutionMinutes: number;
  readonly evaluationOrder: number;
  readonly organizationalUnitId: string | null;
  readonly serviceId: string | null;
};

export type ConfigSlaEscalationSnapshot = {
  readonly id: string;
  readonly slaProfileId: string;
  readonly triggerOffsetMinutes: number;
  readonly targetGroupId: string | null;
  /** Paket 2.9 (K3): present (true) only for on-call targets; older snapshots omit it. */
  readonly targetOnCall?: boolean;
};

export type ConfigPriorityMatrixSnapshot = {
  readonly id: string;
  readonly impact: string;
  readonly urgency: string;
  readonly priority: TicketPriority;
};

/** Shared template scope. Missing only in legacy header-only snapshots. */
export type ConfigTemplateScopeSnapshot = {
  readonly serviceIds: readonly string[];
  readonly categoryIds: readonly string[];
  readonly groupIds: readonly string[];
};

export type ConfigPlaybookScopeSnapshot = {
  readonly serviceIds: readonly string[];
  readonly categoryIds: readonly string[];
};

export type ConfigPlaybookStepSnapshot = {
  readonly stepKey: string;
  readonly position: number;
  readonly title: string;
  readonly instructions: string | null;
  readonly required: boolean;
  readonly knowledgeArticleId: string | null;
  readonly responseTemplateId: string | null;
};

/** Shared (non-personal) response template definition and complete scope. */
export type ConfigResponseTemplateSnapshot = {
  readonly id: string;
  readonly name: string;
  readonly bodyBs: string;
  readonly bodyEn: string | null;
  readonly kind: ResponseTemplateKind;
  readonly tags: readonly string[];
  readonly isActive: boolean;
  readonly deletedAt: string | null;
  /** Absent in legacy snapshots; new snapshots always include it. */
  readonly scope?: ConfigTemplateScopeSnapshot;
};

/**
 * Playbook definition. `version` records the captured revision; applying a
 * changed step definition increments the target's current version instead of
 * restoring this number and moving the target revision backwards.
 */
export type ConfigPlaybookSnapshot = {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly isActive: boolean;
  readonly deletedAt: string | null;
  /** Absent in legacy snapshots. */
  readonly version?: number;
  /** Scope and steps are absent only in legacy header-only snapshots. */
  readonly scope?: ConfigPlaybookScopeSnapshot;
  readonly steps?: readonly ConfigPlaybookStepSnapshot[];
};

export type ConfigSnapshot = {
  readonly schemaVersion: 1;
  readonly capturedAt: string;
  readonly scopes: readonly string[];
  readonly rollbackOfVersion: number | null;
  /** SHA-256 precondition over the Service/FormVersion row set; absent on legacy snapshots. */
  readonly catalogStateHash?: string;
  readonly settings: Readonly<Record<string, SettingValue>>;
  readonly routing: {
    readonly rules: readonly ConfigRoutingRuleSnapshot[];
    readonly configuration: {
      readonly unroutedQueueEnabled: boolean;
      readonly unroutedQueueOwnerRole: string;
      /**
       * Mirrors `RoutingConfiguration.requireCoverage` so a snapshot can be
       * re-evaluated by the same coverage logic the runtime uses.
       */
      readonly requireCoverage: boolean;
    };
  };
  readonly sla: {
    readonly calendars: readonly ConfigSlaCalendarSnapshot[];
    readonly profiles: readonly ConfigSlaProfileSnapshot[];
    readonly rules: readonly ConfigSlaRuleSnapshot[];
    readonly escalations: readonly ConfigSlaEscalationSnapshot[];
    readonly priorityMatrix: readonly ConfigPriorityMatrixSnapshot[];
  };
  readonly catalog: {
    readonly services: readonly ConfigServiceSnapshot[];
  };
  readonly forms: {
    readonly versions: readonly ConfigFormVersionSnapshot[];
  };
  readonly references: {
    readonly organizationalUnits: readonly ConfigOrganizationalUnitSnapshot[];
    readonly groups: readonly { readonly id: string }[];
  };
  /** Absent in snapshots captured before package 1.4. */
  readonly templates?: {
    readonly responseTemplates: readonly ConfigResponseTemplateSnapshot[];
    readonly playbooks: readonly ConfigPlaybookSnapshot[];
  };
};

export type ConfigVersionResponse = {
  readonly id: string;
  readonly version: number;
  readonly status: ConfigVersionStatus;
  readonly releaseNotes: string | null;
  readonly createdByUserId: string | null;
  readonly activatedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly rollbackOfVersion: number | null;
  /**
   * W3.64 (`BA-config-versioning-12`): the last recorded shadow run, so the screen
   * shows what the database knows instead of what this tab happened to compute.
   */
  readonly shadow: ConfigShadowEvidence | null;
  /** Paket 2.9 (K4): set when the version was created from an imported package. */
  readonly importedFrom: {
    readonly sourceEnvironment: string;
    readonly sourceVersion: number;
    readonly exportedAt: string;
    readonly signature: string;
  } | null;
  /**
   * W3.67 (`BA-config-versioning-15`): whether the stored snapshot still matches the
   * hash written with it. `untracked` is a row from before the hash existed (or one a
   * backfill has not reached yet) — reported, not assumed.
   */
  readonly snapshotIntegrity: 'ok' | 'untracked' | 'corrupt';
  /** Canonical size of the stored snapshot, or null for a pre-W3.67 row. */
  readonly snapshotBytes: number | null;
  /**
   * W3.68 (`BA-config-versioning-16`): the instant the retention policy emptied this
   * version's snapshot, or null while the version is retained in full. The row keeps
   * its audit skeleton (number, status, dates, scopes) but no configuration content, so
   * the screen can say "expired" instead of showing an empty setup as the real one.
   */
  readonly snapshotRedactedAt: string | null;
};

/**
 * W3.67: one page of versions. `nextCursor` is the version number to continue below,
 * opaque to the caller; `hasMore` is separated from it so a client never has to infer
 * "there is more" from a nullable field.
 */
export type ConfigVersionPage = {
  readonly items: readonly ConfigVersionResponse[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
};

export type ConfigVersionDetailResponse = ConfigVersionResponse & {
  readonly snapshot: ConfigSnapshot;
};

export type ConfigShadowDiff = {
  readonly sampleSize: number;
  readonly routingGroupMismatches: number;
  readonly slaRuleMismatches: number;
  /** Tickets where **either** routing or SLA resolves differently (W3.64). */
  readonly ticketsWithMismatch: number;
};

/**
 * W3.91 (`BA-config-versioning-18`): what the sample actually covered.
 *
 * "The last 200 tickets" was bounded and honest, but it said nothing about *which*
 * configurations it exercised: a routing rule for a service nobody opened in that
 * window was never looked at, and the run still reported "0 mismatches". Coverage
 * makes that visible - how many distinct combinations the window contained, how many
 * of them the sample reached, and the same count per dimension.
 *
 * Counts only, never ticket content: the audit policy for this module is that no
 * ticket field leaves the run.
 */
export type ConfigShadowCoverageDimension = {
  /** Distinct values of this dimension in the window. */
  readonly strata: number;
  /** Distinct values of this dimension that the sample actually contains. */
  readonly covered: number;
  /** `covered / strata`, rounded to four decimals; 0 when the window is empty. */
  readonly ratio: number;
};

export type ConfigShadowCoverage = {
  /** Tickets the run looked at before selecting (`configVersioningShadowWindowSize`). */
  readonly windowSize: number;
  /** Distinct `originUnitId|serviceId|priority` combinations in the window. */
  readonly strata: number;
  /** Those combinations the sample contains. */
  readonly coveredStrata: number;
  /** `coveredStrata / strata`, rounded to four decimals; 0 when there are none. */
  readonly ratio: number;
  readonly dimensions: {
    readonly originUnit: ConfigShadowCoverageDimension;
    readonly service: ConfigShadowCoverageDimension;
    readonly priority: ConfigShadowCoverageDimension;
  };
};

/**
 * W3.64 (`BA-config-versioning-12`): the shadow verdict as it is stored and returned.
 *
 * `accepted` is a statement about a threshold, so the threshold travels with it - an
 * old run read after a policy change still says which policy it was judged by
 * (`policyVersion`, `maxMismatchRatio`) instead of silently inheriting the new one.
 */
export type ConfigShadowEvidence = ConfigShadowDiff & {
  readonly runAt: string;
  readonly actorUserId: string | null;
  readonly mismatchRatio: number;
  readonly maxMismatchRatio: number;
  readonly policyVersion: number;
  readonly accepted: boolean;
  /**
   * `no-sample` when there was nothing to sample, `coverage` when the sample did not
   * reach enough distinct configurations (W3.91), `mismatch-ratio` when too many
   * tickets resolve differently, `accepted` otherwise.
   */
  readonly reason: 'accepted' | 'mismatch-ratio' | 'no-sample' | 'coverage';
  /** W3.91: how stratified the sample was, and how much of the window it reached. */
  readonly coverage: ConfigShadowCoverage;
  /**
   * W3.91: the coverage threshold this run was judged by (0 = not a gate). Travels
   * with the evidence for the same reason `maxMismatchRatio` does - a run judged by
   * an older policy must not be read as a run judged by today's.
   */
  readonly minCoverageRatio: number;
};

export type ConfigShadowResult = ConfigShadowEvidence;

export type ShadowTicketSample = {
  readonly originUnitId: string;
  readonly serviceId: string;
  readonly priority: TicketPriority;
};
