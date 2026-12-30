import { PrismaService } from '../../common/prisma/prisma.service';
import { recordAuditEntry } from '../audit-log/record-audit-entry';
import { auditLogActions, auditLogEntityTypes } from '../audit-log/audit-log.constants';
import type { JsonValue } from '../change-log/change-log.types';
import type { SupportBundleExportScope } from './support-bundle-export-policy';

export const supportBundleExportLifecycleFailureReasons = Object.freeze([
  'generation_failed',
  'generation_timed_out',
  'state_transition_failed',
  'download_stream_failed',
  'download_timed_out',
  'download_audit_failed',
] as const);

export type SupportBundleExportLifecycleFailureReason =
  (typeof supportBundleExportLifecycleFailureReasons)[number];

const supportBundleExportLifecycleInterruptionReason = 'client_aborted' as const;

type SupportBundleExportLifecycleAuditBase = {
  readonly actorUserId: string;
  /** HTTP request correlation id; it is never written into bundle contents. */
  readonly requestId: string;
  /** Immutable approval-store id that joins request, approval, and delivery events. */
  readonly exportRequestId: string;
  readonly scope: readonly SupportBundleExportScope[];
};

export type SupportBundleExportLifecycleAuditInput =
  | (SupportBundleExportLifecycleAuditBase & { readonly event: 'started' })
  | (SupportBundleExportLifecycleAuditBase & {
      readonly event: 'failed';
      readonly reason:
        | 'generation_failed'
        | 'generation_timed_out'
        | 'state_transition_failed';
    })
  | (SupportBundleExportLifecycleAuditBase & {
      readonly event: 'interrupted';
      readonly reason: typeof supportBundleExportLifecycleInterruptionReason;
    })
  | (SupportBundleExportLifecycleAuditBase & {
      readonly event: 'download-started';
    })
  | (SupportBundleExportLifecycleAuditBase & {
      readonly event: 'downloaded';
      readonly bytes: number;
      readonly durationMs: number;
    })
  | (SupportBundleExportLifecycleAuditBase & {
      readonly event: 'download-failed';
      readonly reason:
        | 'download_stream_failed'
        | 'download_timed_out'
        | 'download_audit_failed';
      readonly bytes: number;
    })
  | (SupportBundleExportLifecycleAuditBase & {
      readonly event: 'download-interrupted';
      readonly reason: typeof supportBundleExportLifecycleInterruptionReason;
      readonly bytes: number;
    });

/**
 * Append one bounded lifecycle fact. Failure details are a closed vocabulary;
 * raw exception text, paths, request bodies, and bundle content are never audited.
 */
export async function recordSupportBundleExportLifecycleAudit(
  prisma: PrismaService,
  input: SupportBundleExportLifecycleAuditInput,
): Promise<void> {
  let action: string;
  let metadata: Record<string, unknown>;
  const scope = [...input.scope];

  switch (input.event) {
    case 'started':
      action = auditLogActions.supportBundleExportStarted;
      metadata = { scope };
      break;
    case 'failed':
      assertFailureReason(input.reason, [
        'generation_failed',
        'generation_timed_out',
        'state_transition_failed',
      ]);
      action = auditLogActions.supportBundleExportFailed;
      metadata = { reason: input.reason, scope };
      break;
    case 'interrupted':
      assertInterruptionReason(input.reason);
      action = auditLogActions.supportBundleExportInterrupted;
      metadata = { reason: input.reason, scope };
      break;
    case 'download-started':
      action = auditLogActions.supportBundleExportDownloadStarted;
      metadata = { scope };
      break;
    case 'downloaded':
      assertNonNegativeSafeInteger(input.bytes, 'bytes');
      assertNonNegativeSafeInteger(input.durationMs, 'durationMs');
      action = auditLogActions.supportBundleExportDownloaded;
      metadata = { bytes: input.bytes, durationMs: input.durationMs, scope };
      break;
    case 'download-failed':
      assertFailureReason(input.reason, [
        'download_stream_failed',
        'download_timed_out',
        'download_audit_failed',
      ]);
      assertNonNegativeSafeInteger(input.bytes, 'bytes');
      action = auditLogActions.supportBundleExportDownloadFailed;
      metadata = { bytes: input.bytes, reason: input.reason, scope };
      break;
    case 'download-interrupted':
      assertInterruptionReason(input.reason);
      assertNonNegativeSafeInteger(input.bytes, 'bytes');
      action = auditLogActions.supportBundleExportDownloadInterrupted;
      metadata = { bytes: input.bytes, reason: input.reason, scope };
      break;
  }

  await recordAuditEntry(prisma, {
    action,
    entityType: auditLogEntityTypes.supportBundle,
    entityId: input.exportRequestId,
    metadata: metadata as JsonValue,
    actorUserId: input.actorUserId,
    requestId: input.requestId,
  });
}

function assertFailureReason(
  value: string,
  allowed: readonly SupportBundleExportLifecycleFailureReason[],
): asserts value is SupportBundleExportLifecycleFailureReason {
  if (!allowed.includes(value as SupportBundleExportLifecycleFailureReason)) {
    throw new Error('SUPPORT_BUNDLE_EXPORT_LIFECYCLE_REASON_INVALID');
  }
}

function assertInterruptionReason(
  value: string,
): asserts value is typeof supportBundleExportLifecycleInterruptionReason {
  if (value !== supportBundleExportLifecycleInterruptionReason) {
    throw new Error('SUPPORT_BUNDLE_EXPORT_LIFECYCLE_REASON_INVALID');
  }
}

function assertNonNegativeSafeInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`SUPPORT_BUNDLE_EXPORT_LIFECYCLE_${field.toUpperCase()}_INVALID`);
  }
}
