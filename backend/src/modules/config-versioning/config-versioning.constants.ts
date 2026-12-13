export const configSnapshotSchemaVersion = 1;

export const configVersioningScopes = {
  settings: 'settings',
  routing: 'routing',
  sla: 'sla',
  serviceCatalog: 'service_catalog',
  serviceForms: 'service_forms',
  /** Package 1.4 — shared response templates and playbooks. */
  templates: 'templates',
} as const;

export const configVersioningScopeValues = Object.values(
  configVersioningScopes,
);

export const configVersioningShadowSampleSize = 200;

/**
 * W3.91 (`BA-config-versioning-18`): how many recent tickets the run **looks at**
 * before it selects the sample. The window is twice the sample so that a stratified
 * pick can reach every stratum in it instead of only the newest one; it stays bounded
 * for the same reason the sample always was.
 */
export const configVersioningShadowWindowSize = 400;

/**
 * W3.67 (`BA-config-versioning-15`): what a stored snapshot may weigh and what a page
 * of versions may return.
 *
 * A snapshot is captured from live state, so its size is a property of the installation,
 * not of a request — which is why the budget is generous (8 MB is ~40x the largest known
 * installation snapshot). It exists to stop the pathological case: an installation that
 * grows a settings map or a form schema without bound turns every list, diff and
 * activation into a multi-megabyte read, and every backup into a copy of it.
 */
export const configSnapshotLimits = {
  /** Largest canonical snapshot this build writes; bigger captures are refused. */
  maxBytes: 8 * 1024 * 1024,
  /** Largest snapshot pair a diff may compare - the response carries both sides. */
  diffMaxBytes: 8 * 1024 * 1024,
  /** Largest number of changed paths a diff may return before it stops being readable. */
  diffMaxChanges: 5_000,
  /** `GET /config-versions` page size: default and ceiling. */
  listPageDefault: 25,
  listPageMax: 100,
} as const;

export { auditLogGenesisHash } from '../audit-log/audit-log.constants';

export const configVersioningErrorCodes = {
  disabled: 'CONFIG_VERSIONING_DISABLED',
  rollbackDisabled: 'ROLLBACK_DISABLED',
  shadowDisabled: 'SHADOW_MODE_DISABLED',
  /**
   * W3.64 (`BA-config-versioning-12`): shadowing a version that is already ACTIVE or
   * ROLLED_BACK would describe a decision that has already been taken.
   */
  shadowNotReady: 'CONFIG_SHADOW_NOT_READY',
  /**
   * W3.64: shadow mode is enforced and this version has no accepted run for the
   * snapshot it carries - either nobody ran one, or the run was over the threshold.
   * `context.reason` says which (`no-run` / `mismatch-ratio`).
   */
  shadowThresholdNotMet: 'CONFIG_SHADOW_THRESHOLD_NOT_MET',
  notFound: 'CONFIG_VERSION_NOT_FOUND',
  againstNotFound: 'CONFIG_VERSION_AGAINST_NOT_FOUND',
  invalidSnapshot: 'INVALID_CONFIG_SNAPSHOT',
  validationFailed: 'CONFIG_VALIDATION_FAILED',
  alreadyActive: 'CONFIG_VERSION_ALREADY_ACTIVE',
  /**
   * W3.27 (`BA-config-versioning-04`): the state machine moved under the caller.
   * Same code as the settings writer's conflict (`W3.26`), because it is the same
   * instruction to the screen: reload and decide again.
   */
  stale: 'CONFIG_STALE',
  noPreviousVersion: 'NO_PREVIOUS_CONFIG_VERSION',
  reasonRequired: 'REASON_REQUIRED',
  applyFailed: 'CONFIG_APPLY_FAILED',
  /**
   * W3.28 (`BA-config-versioning-05`): the transaction wrote a different state
   * than the snapshot describes. Nothing is promoted - the caller gets the paths.
   */
  applyParityMismatch: 'CONFIG_APPLY_PARITY_MISMATCH',
  /**
   * W3.33 (`BA-config-versioning-11`): the apply produced less than the snapshot
   * carried. Parity cannot see this on its own - it compares applied against live, and
   * both sides are missing the row.
   */
  applyIncomplete: 'CONFIG_APPLY_INCOMPLETE',
  catalogStateConflict: 'CONFIG_CATALOG_STATE_CONFLICT',
  catalogInvariantViolation: 'CONFIG_CATALOG_INVARIANT_VIOLATION',
  templatesInvariantViolation: 'CONFIG_TEMPLATES_INVARIANT_VIOLATION',
  // Paket 2.9 (K4): config packages.
  packageInvalid: 'CONFIG_PACKAGE_INVALID',
  packageChecksumMismatch: 'CONFIG_PACKAGE_CHECKSUM_MISMATCH',
  packageSignatureInvalid: 'CONFIG_PACKAGE_SIGNATURE_INVALID',
  packageUnsignedNotConfirmed: 'CONFIG_PACKAGE_UNSIGNED_NOT_CONFIRMED',
  packageBlocked: 'CONFIG_PACKAGE_UNRESOLVED_REFERENCES',
  packageSourceInconsistent: 'CONFIG_PACKAGE_SOURCE_INCONSISTENT',
  // W3.65 (`BA-config-versioning-13`): the package chain of trust and the import policy.
  packageSignatureRequired: 'CONFIG_PACKAGE_SIGNATURE_REQUIRED',
  packageSignatureKeyUnknown: 'CONFIG_PACKAGE_SIGNATURE_KEY_UNKNOWN',
  packageSourceNotAllowed: 'CONFIG_PACKAGE_SOURCE_NOT_ALLOWED',
  packageExpired: 'CONFIG_PACKAGE_EXPIRED',
  packageReplayed: 'CONFIG_PACKAGE_REPLAYED',
  packageSigningNotConfigured: 'CONFIG_PACKAGE_SIGNING_NOT_CONFIGURED',
  /**
   * W3.67 (`BA-config-versioning-15`): the stored JSON no longer matches the hash that
   * was written with it. Something changed the row outside this application - a manual
   * edit, a partial restore, a corrupted page. The snapshot is refused, not rendered and
   * never applied.
   */
  snapshotCorrupted: 'CONFIG_SNAPSHOT_CORRUPTED',
  /**
   * W3.67: the snapshot this installation just captured is over the size budget.
   * Refused at write time, so no oversized version ever becomes activatable.
   */
  snapshotTooLarge: 'CONFIG_SNAPSHOT_TOO_LARGE',
  /** W3.67: the two snapshots differ in more paths than a diff may report. */
  diffTooLarge: 'CONFIG_DIFF_TOO_LARGE',
  /** W3.67: the page cursor is not a version number this list can continue from. */
  invalidCursor: 'CONFIG_PAGE_CURSOR_INVALID',
  /**
   * W3.68 (`BA-config-versioning-16`): the retention policy has emptied this
   * version's snapshot. The row stays - that is the audit trail - but the content it
   * carried is gone, so nothing can be diffed, exported, shadowed or activated from it.
   */
  snapshotRedacted: 'CONFIG_SNAPSHOT_REDACTED',
} as const;

export type ConfigVersioningErrorCode =
  (typeof configVersioningErrorCodes)[keyof typeof configVersioningErrorCodes];

export const configVersioningErrorMessages: Record<
  ConfigVersioningErrorCode,
  string
> = {
  CONFIG_VERSIONING_DISABLED: 'Config versioning is disabled',
  ROLLBACK_DISABLED: 'Config version rollback is disabled',
  SHADOW_MODE_DISABLED: 'Config version shadow mode is disabled',
  CONFIG_SHADOW_NOT_READY:
    'Config version shadow runs are available for draft, validated and shadowed versions only',
  CONFIG_SHADOW_THRESHOLD_NOT_MET:
    'Config version shadow evidence is missing or over the acceptance threshold; nothing was activated',
  CONFIG_VERSION_NOT_FOUND: 'Config version was not found',
  CONFIG_VERSION_AGAINST_NOT_FOUND:
    'The comparison config version was not found',
  INVALID_CONFIG_SNAPSHOT: 'Config version snapshot is invalid',
  CONFIG_VALIDATION_FAILED: 'Config version validation failed',
  CONFIG_VERSION_ALREADY_ACTIVE: 'Config version is already active',
  CONFIG_STALE:
    'The configuration version changed while this action was being prepared; reload and try again',
  NO_PREVIOUS_CONFIG_VERSION: 'No previous config version is available to restore',
  REASON_REQUIRED: 'A reason is required for this config version change',
  CONFIG_APPLY_FAILED: 'Config version could not be applied to live state',
  CONFIG_APPLY_INCOMPLETE:
    'The activation did not apply every row the snapshot carries; nothing was promoted',
  CONFIG_APPLY_PARITY_MISMATCH:
    'The applied state does not match the config version snapshot; nothing was activated',
  CONFIG_CATALOG_STATE_CONFLICT:
    'Service catalog changed after this config snapshot was captured; create or import a fresh snapshot',
  CONFIG_CATALOG_INVARIANT_VIOLATION:
    'Config snapshot violates service-catalog domain invariants',
  CONFIG_TEMPLATES_INVARIANT_VIOLATION:
    'Config snapshot violates template and playbook domain invariants',
  CONFIG_PACKAGE_INVALID: 'The file is not a valid configuration package',
  CONFIG_PACKAGE_CHECKSUM_MISMATCH: 'The configuration package was modified after export (checksum mismatch)',
  CONFIG_PACKAGE_SIGNATURE_INVALID: 'The configuration package signature is invalid',
  CONFIG_PACKAGE_UNSIGNED_NOT_CONFIRMED: 'The configuration package is not signed; confirm the import explicitly',
  CONFIG_PACKAGE_UNRESOLVED_REFERENCES: 'The configuration package references entities that do not exist here',
  CONFIG_PACKAGE_SOURCE_INCONSISTENT: 'The source configuration references entities without a natural key',
  CONFIG_PACKAGE_SIGNATURE_REQUIRED:
    'This installation requires a signed configuration package and the file carries no signature',
  CONFIG_PACKAGE_SIGNATURE_KEY_UNKNOWN:
    'The configuration package is signed with a key this installation does not trust',
  CONFIG_PACKAGE_SOURCE_NOT_ALLOWED:
    'Configuration packages from this source environment are not allowed here',
  CONFIG_PACKAGE_EXPIRED: 'The configuration package is older than this installation accepts',
  CONFIG_PACKAGE_REPLAYED: 'This configuration package was already imported here',
  CONFIG_PACKAGE_SIGNING_NOT_CONFIGURED:
    'Package signing keys are configured but no active key could be resolved; nothing was exported',
  CONFIG_SNAPSHOT_CORRUPTED:
    'The stored configuration snapshot does not match its recorded hash; it was modified outside this application and will not be read or applied',
  CONFIG_SNAPSHOT_TOO_LARGE:
    'The configuration snapshot is larger than this installation allows; nothing was captured',
  CONFIG_DIFF_TOO_LARGE:
    'The two configuration versions differ in more places than one diff may report; compare them against a closer version',
  CONFIG_PAGE_CURSOR_INVALID: 'The requested page cursor is not valid for this list',
  CONFIG_SNAPSHOT_REDACTED:
    'The snapshot of this config version was redacted by the retention policy; it can no longer be diffed, exported, shadowed or activated',
};
