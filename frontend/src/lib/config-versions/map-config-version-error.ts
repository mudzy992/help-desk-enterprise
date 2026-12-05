import { ApiError } from "@/services/api";

export type ConfigVersionErrorKey =
  | "configVersions.errorUnauthorized"
  | "configVersions.errorForbidden"
  | "configVersions.errorDisabled"
  | "configVersions.errorShadowDisabled"
  | "configVersions.errorReason"
  | "configVersions.errorNotFound"
  | "configVersions.errorAlreadyActive"
  /**
   * W3.27 (`BA-config-versioning-04`): somebody else activated a different version
   * while this screen was open. Nothing was applied; the answer is "reload".
   */
  | "configVersions.errorStale"
  | "configVersions.errorParity"
  | "configVersions.errorNoPrevious"
  | "configVersions.errorValidation"
  | "configVersions.errorPackageInvalid"
  | "configVersions.errorPackageTooLarge"
  | "configVersions.errorPackageChecksum"
  | "configVersions.errorPackageSignature"
  | "configVersions.errorPackageUnsigned"
  | "configVersions.errorPackageUnresolved"
  | "configVersions.errorPackageSource"
  /**
   * W3.65 (`BA-config-versioning-13`): the package chain of trust and the import policy.
   * Each is a different answer: "sign it", "add the key", "ask the source", "export
   * again", "this file was already applied here".
   */
  | "configVersions.errorPackageSignatureRequired"
  | "configVersions.errorPackageSignatureKeyUnknown"
  | "configVersions.errorPackageSourceNotAllowed"
  | "configVersions.errorPackageExpired"
  | "configVersions.errorPackageReplay"
  | "configVersions.errorPackageSigning"
  /**
   * W3.67 (`BA-config-versioning-15`): three answers that were previously one
   * "invalid snapshot": the row was edited outside the application, the snapshot is
   * larger than this installation allows, or the two versions differ in more places
   * than one diff may report.
   */
  | "configVersions.errorSnapshotCorrupted"
  | "configVersions.errorSnapshotTooLarge"
  | "configVersions.errorDiffTooLarge"
  /**
   * W3.68 (`BA-config-versioning-16`): the retention policy emptied the snapshot after
   * its period expired. Nothing is broken and nothing can be reloaded - the version is
   * simply past its retention and can no longer be diffed, exported or applied.
   */
  | "configVersions.errorSnapshotRedacted"
  | "configVersions.errorPageCursor"
  | "configVersions.errorGeneric";

const packageErrorKeys: Readonly<Record<string, ConfigVersionErrorKey>> = {
  CONFIG_PACKAGE_INVALID: "configVersions.errorPackageInvalid",
  CONFIG_PACKAGE_CHECKSUM_MISMATCH: "configVersions.errorPackageChecksum",
  CONFIG_PACKAGE_SIGNATURE_INVALID: "configVersions.errorPackageSignature",
  CONFIG_PACKAGE_UNSIGNED_NOT_CONFIRMED: "configVersions.errorPackageUnsigned",
  CONFIG_PACKAGE_UNRESOLVED_REFERENCES: "configVersions.errorPackageUnresolved",
  CONFIG_PACKAGE_SOURCE_INCONSISTENT: "configVersions.errorPackageSource",
  CONFIG_PACKAGE_SIGNATURE_REQUIRED: "configVersions.errorPackageSignatureRequired",
  CONFIG_PACKAGE_SIGNATURE_KEY_UNKNOWN: "configVersions.errorPackageSignatureKeyUnknown",
  CONFIG_PACKAGE_SOURCE_NOT_ALLOWED: "configVersions.errorPackageSourceNotAllowed",
  CONFIG_PACKAGE_EXPIRED: "configVersions.errorPackageExpired",
  CONFIG_PACKAGE_REPLAYED: "configVersions.errorPackageReplay",
  CONFIG_PACKAGE_SIGNING_NOT_CONFIGURED: "configVersions.errorPackageSigning",
};

export function mapConfigVersionError(error: unknown): ConfigVersionErrorKey {
  if (!(error instanceof ApiError)) {
    return "configVersions.errorGeneric";
  }
  if (error.status === 401) {
    return "configVersions.errorUnauthorized";
  }
  const packageKey = packageErrorKeys[error.code];
  if (packageKey !== undefined) {
    return packageKey;
  }
  // W3.67: a 413 is either an oversized upload or an oversized snapshot, and the code
  // says which - the operator's next step is different (smaller file vs. smaller estate).
  if (error.code === "CONFIG_SNAPSHOT_TOO_LARGE") {
    return "configVersions.errorSnapshotTooLarge";
  }
  if (error.status === 413) {
    return "configVersions.errorPackageTooLarge";
  }
  if (error.code === "CONFIG_SNAPSHOT_CORRUPTED") {
    return "configVersions.errorSnapshotCorrupted";
  }
  // W3.68: the retention policy emptied the snapshot; nothing to diff, export or apply.
  if (error.code === "CONFIG_SNAPSHOT_REDACTED") {
    return "configVersions.errorSnapshotRedacted";
  }
  if (error.code === "CONFIG_DIFF_TOO_LARGE") {
    return "configVersions.errorDiffTooLarge";
  }
  // A cursor the server refuses means the page was stale: reload instead of retrying.
  if (error.code === "CONFIG_PAGE_CURSOR_INVALID") {
    return "configVersions.errorPageCursor";
  }
  if (error.code === "SHADOW_MODE_DISABLED") {
    return "configVersions.errorShadowDisabled";
  }
  if (error.code === "ROLLBACK_DISABLED" || error.status === 403) {
    return "configVersions.errorForbidden";
  }
  if (error.code === "CONFIG_VERSIONING_DISABLED" || error.status === 503) {
    return "configVersions.errorDisabled";
  }
  if (error.code === "REASON_REQUIRED") {
    return "configVersions.errorReason";
  }
  if (error.code === "CONFIG_STALE") {
    return "configVersions.errorStale";
  }
  // W3.28: the activation refused to promote itself because the database does not
  // hold what the snapshot says. Nothing changed, so the message is "not applied",
  // not "invalid input".
  if (error.code === "CONFIG_APPLY_PARITY_MISMATCH") {
    return "configVersions.errorParity";
  }
  // W3.33: the apply wrote less than the snapshot carried, so it was rolled back
  // before anything was promoted. Same instruction to the operator as parity: the
  // version was not activated; the paths in `details` say which rows were missing.
  if (error.code === "CONFIG_APPLY_INCOMPLETE") {
    return "configVersions.errorParity";
  }
  if (error.code === "CONFIG_VERSION_ALREADY_ACTIVE") {
    return "configVersions.errorAlreadyActive";
  }
  if (error.code === "NO_PREVIOUS_CONFIG_VERSION") {
    return "configVersions.errorNoPrevious";
  }
  if (
    error.code === "CONFIG_VALIDATION_FAILED" ||
    error.code === "CONFIG_CATALOG_STATE_CONFLICT" ||
    error.code === "CONFIG_CATALOG_INVARIANT_VIOLATION"
  ) {
    return "configVersions.errorValidation";
  }
  if (
    error.code === "CONFIG_VERSION_NOT_FOUND" ||
    error.code === "CONFIG_VERSION_AGAINST_NOT_FOUND" ||
    error.status === 404
  ) {
    return "configVersions.errorNotFound";
  }
  return "configVersions.errorGeneric";
}
