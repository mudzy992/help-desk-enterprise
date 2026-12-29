import type {
  SupportBundleExportScope,
  SupportBundleExportStatus,
} from './support-bundle-export-policy';
import type { SupportBundleAuditSelection } from './support-bundle-audit-policy';

/** Redis-only request state; the short TTL is intentional and fail-closed. */
export type SupportBundleExportRequestRecord = {
  readonly id: string;
  readonly status: SupportBundleExportStatus;
  readonly requestedByUserId: string;
  readonly reason: string;
  readonly scope: readonly SupportBundleExportScope[];
  /** Immutable OU/date selection bound to the four-eyes approval when `audit` is requested. */
  readonly auditSelection: SupportBundleAuditSelection | null;
  readonly createdAt: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly approvedByUserId?: string;
  readonly approvedAt?: string;
  readonly approvedAtMs?: number;
  readonly approvalExpiresAtMs?: number;
  readonly completedAt?: string;
  readonly completedAtMs?: number;
};

/** API response never exposes Redis keys, approval markers, or the MFA proof. */
export type SupportBundleExportRequestView = {
  readonly id: string;
  readonly status: 'PENDING_APPROVAL' | 'APPROVED';
  readonly requestedByUserId: string;
  readonly approvedByUserId: string | null;
  readonly reason: string;
  readonly scope: readonly SupportBundleExportScope[];
  readonly auditSelection: SupportBundleAuditSelection | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly approvalExpiresAt: string | null;
};

export function toSupportBundleExportRequestView(
  request: SupportBundleExportRequestRecord,
): SupportBundleExportRequestView {
  if (request.status !== 'PENDING_APPROVAL' && request.status !== 'APPROVED') {
    throw new Error('Only open support bundle approval requests have a public view');
  }
  return {
    id: request.id,
    status: request.status,
    requestedByUserId: request.requestedByUserId,
    approvedByUserId: request.approvedByUserId ?? null,
    reason: request.reason,
    scope: [...request.scope],
    auditSelection: request.auditSelection ?? null,
    createdAt: request.createdAt,
    expiresAt: new Date(request.expiresAtMs).toISOString(),
    approvalExpiresAt:
      request.approvalExpiresAtMs === undefined
        ? null
        : new Date(request.approvalExpiresAtMs).toISOString(),
  };
}
