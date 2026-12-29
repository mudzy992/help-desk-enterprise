import {
  auditLogSupportBundleSnapshotLimits,
  auditOpaqueIdPattern,
} from '../audit-log/audit-log.constants';

/** Date-only UTC selection. `throughDate` is inclusive; storage queries use the following midnight. */
export type SupportBundleAuditSelection = {
  readonly fromDate: string;
  readonly throughDate: string;
  /** `null` means all units; a selected OU includes its descendants and global audit records. */
  readonly organizationalUnitId: string | null;
};

export const supportBundleAuditExportLimits = auditLogSupportBundleSnapshotLimits;

const dateOnlyPattern = /^\d{4}-\d{2}-\d{2}$/u;

/** Normalize and bound untrusted caller selection; all dates are interpreted in UTC. */
export function normalizeSupportBundleAuditSelection(
  value: unknown,
  now = new Date(),
): SupportBundleAuditSelection | null {
  if (!isSupportBundleAuditSelectionShape(value) || !Number.isFinite(now.getTime())) {
    return null;
  }
  const selection = value as SupportBundleAuditSelection;
  if (
    !isValidDateOnly(selection.fromDate) ||
    !isValidDateOnly(selection.throughDate) ||
    (selection.organizationalUnitId !== null &&
      (selection.organizationalUnitId.length > 128 ||
        !auditOpaqueIdPattern.test(selection.organizationalUnitId)))
  ) {
    return null;
  }
  const from = Date.parse(`${selection.fromDate}T00:00:00.000Z`);
  const through = Date.parse(`${selection.throughDate}T00:00:00.000Z`);
  const today = utcDateOnly(now);
  if (
    from > through ||
    selection.throughDate > today ||
    through - from >= supportBundleAuditExportLimits.maximumDateRangeDays * 86_400_000
  ) {
    return null;
  }
  return {
    fromDate: selection.fromDate,
    throughDate: selection.throughDate,
    organizationalUnitId: selection.organizationalUnitId,
  };
}

/** Shape check for short-lived Redis records; unlike request normalization, this does not use the current date. */
export function isSupportBundleAuditSelectionShape(
  value: unknown,
): value is SupportBundleAuditSelection {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const keys = Object.keys(row).sort();
  return (
    keys.length === 3 &&
    keys[0] === 'fromDate' &&
    keys[1] === 'organizationalUnitId' &&
    keys[2] === 'throughDate' &&
    typeof row.fromDate === 'string' &&
    typeof row.throughDate === 'string' &&
    (row.organizationalUnitId === null ||
      (typeof row.organizationalUnitId === 'string' && row.organizationalUnitId.length > 0))
  );
}

export function isCanonicalSupportBundleAuditSelection(
  value: unknown,
): value is SupportBundleAuditSelection {
  if (!isSupportBundleAuditSelectionShape(value)) return false;
  const selection = value as SupportBundleAuditSelection;
  if (
    !isValidDateOnly(selection.fromDate) ||
    !isValidDateOnly(selection.throughDate) ||
    (selection.organizationalUnitId !== null &&
      (selection.organizationalUnitId.length > 128 ||
        !auditOpaqueIdPattern.test(selection.organizationalUnitId)))
  ) {
    return false;
  }
  const from = Date.parse(`${selection.fromDate}T00:00:00.000Z`);
  const through = Date.parse(`${selection.throughDate}T00:00:00.000Z`);
  return (
    from <= through &&
    through - from < supportBundleAuditExportLimits.maximumDateRangeDays * 86_400_000
  );
}

export function sameSupportBundleAuditSelection(
  left: SupportBundleAuditSelection | null,
  right: SupportBundleAuditSelection | null,
): boolean {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.fromDate === right.fromDate &&
      left.throughDate === right.throughDate &&
      left.organizationalUnitId === right.organizationalUnitId)
  );
}

export function supportBundleAuditSelectionToWindow(selection: SupportBundleAuditSelection): {
  readonly from: Date;
  readonly until: Date;
} {
  const from = Date.parse(`${selection.fromDate}T00:00:00.000Z`);
  const through = Date.parse(`${selection.throughDate}T00:00:00.000Z`);
  return {
    from: new Date(from),
    until: new Date(through + 86_400_000),
  };
}

function isValidDateOnly(value: string): boolean {
  if (!dateOnlyPattern.test(value)) return false;
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

function utcDateOnly(value: Date): string {
  return value.toISOString().slice(0, 10);
}
