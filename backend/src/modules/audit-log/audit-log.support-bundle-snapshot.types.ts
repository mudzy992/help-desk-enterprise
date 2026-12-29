export type AuditLogSupportBundleSnapshotQuery = {
  readonly from: Date;
  /** Exclusive UTC upper bound. */
  readonly until: Date;
  /** Null means all OUs; a list is the selected OU and its descendants. */
  readonly organizationalUnitIds: readonly string[] | null;
  /** SuperAdmin support exports follow the existing audit-list visibility contract. */
  readonly includeGlobalRecords: boolean;
};

export type AuditLogSupportBundleSnapshotIntegrity = {
  /** `partial` means at least one legacy redacted v1 row is sealed and cannot be re-hashed. */
  readonly status: 'verified' | 'partial' | 'disabled';
  readonly verification: 'selected-record-hashes';
  /** A date/OU-filtered excerpt does not contain every predecessor row. */
  readonly chainContinuity: 'not-verified-for-filtered-snapshot';
  readonly checkedRecordCount: number;
  readonly sealedRecordCount: number;
};

export type AuditLogSupportBundleSnapshotSummary = {
  readonly recordCount: number;
  /** Exact UTF-8 byte count of the JSON file, including brackets and final newline. */
  readonly serializedBytes: number;
  /** SHA-256 over the exact serialized, redacted `audit-export.json` bytes. */
  readonly sha256: string;
  readonly integrity: AuditLogSupportBundleSnapshotIntegrity;
};

export type AuditLogSupportBundleSnapshotPreflight = {
  /** The query only reads up to `maximumRecords + 1`, so an overflow is explicit and bounded. */
  readonly recordCount: number;
  readonly metadataBytes: number;
  readonly largestRecordMetadataBytes: number;
};

export type AuditLogSupportBundleSnapshotErrorCode =
  'INVALID_SELECTION' | 'SIZE_LIMIT_EXCEEDED' | 'INTEGRITY_FAILED' | 'SNAPSHOT_CHANGED';

export class AuditLogSupportBundleSnapshotError extends Error {
  constructor(readonly code: AuditLogSupportBundleSnapshotErrorCode) {
    super(code);
    this.name = 'AuditLogSupportBundleSnapshotError';
  }
}
