import type { ChangeLogDiffChange } from "@/lib/change-log/change-log-diff-view";

export const configVersionStatuses = {
  draft: "DRAFT",
  validated: "VALIDATED",
  shadow: "SHADOW",
  active: "ACTIVE",
  rolledBack: "ROLLED_BACK",
} as const;

export type ConfigVersionStatus =
  (typeof configVersionStatuses)[keyof typeof configVersionStatuses];

export const configVersionStatusValues: readonly ConfigVersionStatus[] = [
  configVersionStatuses.draft,
  configVersionStatuses.validated,
  configVersionStatuses.shadow,
  configVersionStatuses.active,
  configVersionStatuses.rolledBack,
];

export type ConfigVersion = {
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
   * W3.64 (`BA-config-versioning-12`): the shadow run the server recorded, so the
   * screen shows persisted evidence instead of whatever this tab computed.
   */
  readonly shadow?: ConfigShadowEvidence | null;
  /** Paket 2.9 (K4): set when created from an imported config package. */
  readonly importedFrom?: {
    readonly sourceEnvironment: string;
    readonly sourceVersion: number;
    readonly exportedAt: string;
    readonly signature: string;
  } | null;
  /**
   * W3.67 (`BA-config-versioning-15`): whether the stored snapshot still matches the
   * hash recorded with it. `untracked` is a row from before the hash existed.
   */
  readonly snapshotIntegrity?: ConfigSnapshotIntegrityState;
  readonly snapshotBytes?: number | null;
  /**
   * W3.68 (`BA-config-versioning-16`): when the retention policy emptied this version's
   * snapshot. The row keeps its number, status and dates, but describes no configuration
   * — so the screen says "expired" instead of showing an empty estate as the real one.
   */
  readonly snapshotRedactedAt?: string | null;
};

/** W3.67: the three states the server can report about a stored snapshot. */
export type ConfigSnapshotIntegrityState = "ok" | "untracked" | "corrupt";

/**
 * W3.67: one page of versions. `nextCursor` is opaque - the screen passes it back as
 * `cursor` and never interprets it.
 */
export type ConfigVersionPage = {
  readonly items: readonly ConfigVersion[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
};

export type ConfigPackageReferenceKind =
  | "organizationalUnit"
  | "group"
  | "service"
  | "serviceCategory"
  | "policyPack"
  | "formVersion"
  | "responseTemplate"
  | "playbook"
  | "slaProfile"
  | "calendar";

/** W3.65 (`BA-config-versioning-13`): "signed by a key this installation does not trust". */
export type ConfigPackageSignatureState =
  "valid" | "invalid" | "unsigned" | "no_key" | "unknown_key";

/** W3.65: one row of the anti-replay ledger, as the preview reports it. */
export type ConfigPackageReplayState = {
  readonly alreadyImported: boolean;
  readonly importedAt: string | null;
  readonly importedByUserId: string | null;
};

/** W3.65: the import policy this installation applies, echoed to the screen. */
export type ConfigPackageImportPolicy = {
  readonly allowedSourceEnvironments: readonly string[];
  readonly maxAgeDays: number;
  readonly signingKeysConfigured: boolean;
  readonly signedPackageRequired: boolean;
  readonly expiresAt: string | null;
};

/** W3.65: every reason the import is refused, in the order the API answers them. */
export type ConfigPackageImportBlocker =
  | "signature_invalid"
  | "signature_key_unknown"
  | "signature_required"
  | "unsigned_not_confirmed"
  | "source_not_allowed"
  | "expired"
  | "replayed"
  | "unresolved_references";

export type ConfigPackageResolutionItem = {
  readonly kind: ConfigPackageReferenceKind;
  readonly key: string;
  readonly status: "resolved" | "mapped" | "missing" | "ambiguous";
  readonly localId: string | null;
  readonly blocking: boolean;
  readonly usedBy: readonly string[];
};

export type ConfigPackageMappings = Partial<
  Record<ConfigPackageReferenceKind, Record<string, string>>
>;

export type ConfigPackageImportReport = {
  readonly header: {
    readonly appVersion: string;
    readonly sourceEnvironment: string;
    readonly sourceVersion: number;
    readonly exportedAt: string;
    readonly includesEnvironmentBound: boolean;
  };
  readonly candidates: Partial<
    Record<ConfigPackageReferenceKind, readonly { readonly id: string; readonly key: string }[]>
  >;
  readonly checksum: string;
  readonly signature: ConfigPackageSignatureState;
  /** W3.65: the trusted key that verified it (or the unknown key that claimed it). */
  readonly signatureKeyId: string | null;
  /** W3.65: the anti-replay identity of the package (null for a format-1 file). */
  readonly packageId: string | null;
  readonly replay: ConfigPackageReplayState;
  readonly policy: ConfigPackageImportPolicy;
  readonly items: readonly ConfigPackageResolutionItem[];
  readonly settings: {
    readonly applied: readonly string[];
    readonly skippedEnvironmentBound: readonly string[];
    readonly skippedUnknown: readonly string[];
  };
  readonly created: {
    readonly calendars: readonly string[];
    readonly slaProfiles: readonly string[];
  };
  readonly skipped: Readonly<Record<string, readonly string[]>>;
  readonly blockingCount: number;
  readonly canImport: boolean;
  readonly blockers: readonly ConfigPackageImportBlocker[];
};

export type ConfigValidationIssue = {
  readonly code: string;
  readonly path: string;
  readonly message: string;
};

export type ConfigValidationResult = {
  readonly valid: boolean;
  readonly errors: readonly ConfigValidationIssue[];
};

export type ConfigVersionDiffChange = ChangeLogDiffChange;

export type ConfigVersionDiff = {
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly changes: readonly ConfigVersionDiffChange[];
};

export type ConfigShadowDiff = {
  readonly sampleSize: number;
  readonly routingGroupMismatches: number;
  readonly slaRuleMismatches: number;
  /** W3.64: tickets whose routing **or** SLA would change (the acceptance ratio). */
  readonly ticketsWithMismatch?: number;
};

/**
 * W3.64 (`BA-config-versioning-12`): a run judged against a threshold. The threshold
 * travels with the verdict - an older run read after a policy change still says which
 * policy judged it.
 */
export type ConfigShadowEvidence = ConfigShadowDiff & {
  readonly runAt: string;
  readonly actorUserId: string | null;
  readonly mismatchRatio: number;
  readonly maxMismatchRatio: number;
  readonly policyVersion: number;
  readonly accepted: boolean;
  readonly reason: "accepted" | "mismatch-ratio" | "no-sample";
};
