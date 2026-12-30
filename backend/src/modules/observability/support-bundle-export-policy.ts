import {
  supportBundleAuditExportFileName,
  supportBundleConfigSnapshotFileName,
  supportBundleManifestFileName,
  supportBundleRecentLogsFileName,
} from './observability.constants';

export const supportBundleExportScopes = [
  'configuration',
  'audit',
  'recent-logs',
] as const;
export type SupportBundleExportScope = (typeof supportBundleExportScopes)[number];

export const supportBundleExportStatuses = [
  'PENDING_AUDIT',
  'PENDING_APPROVAL',
  'APPROVAL_AUDIT_PENDING',
  'APPROVED',
  'GENERATING',
  'COMPLETED',
  'FAILED',
  'INTERRUPTED',
] as const;
export type SupportBundleExportStatus =
  (typeof supportBundleExportStatuses)[number];

/** Short-lived, purpose-bound four-eyes approval for one exact bundle scope. */
export const supportBundleExportPolicy = Object.freeze({
  requestValidityMs: 10 * 60_000,
  approvalValidityMs: 5 * 60_000,
  recordRetentionMs: 60 * 60_000,
  maximumOpenRequests: 100,
  maximumListedRequests: 50,
  minimumReasonLength: 10,
  maximumReasonLength: 500,
});

export const supportBundleArchiveEntryAllowlist = Object.freeze([
  supportBundleManifestFileName,
  supportBundleConfigSnapshotFileName,
  supportBundleAuditExportFileName,
  supportBundleRecentLogsFileName,
] as const);

export function isSupportBundleExportScope(
  value: unknown,
): value is SupportBundleExportScope {
  return (
    typeof value === 'string' &&
    (supportBundleExportScopes as readonly string[]).includes(value)
  );
}

/** Canonicalizes a non-empty subset; invalid or duplicated values fail closed. */
export function normalizeSupportBundleExportScope(
  values: readonly unknown[],
): readonly SupportBundleExportScope[] | null {
  if (values.length < 1 || values.length > supportBundleExportScopes.length) {
    return null;
  }
  const result: SupportBundleExportScope[] = [];
  for (const value of values) {
    if (!isSupportBundleExportScope(value) || result.includes(value)) return null;
    result.push(value);
  }
  return result.sort((left, right) => left.localeCompare(right));
}

export function isAllowedSupportBundleEntry(value: string): boolean {
  return (supportBundleArchiveEntryAllowlist as readonly string[]).includes(value);
}
