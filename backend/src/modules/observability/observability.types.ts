import type { Readable } from 'node:stream';
import type { AuditLogSupportBundleSnapshotSummary } from '../audit-log/audit-log.support-bundle-snapshot.types';
import type { SupportBundleAuditSelection } from './support-bundle-audit-policy';

export type SupportBundleConfiguration = {
  readonly auditRetentionDays: number;
  readonly requestLogRetentionDays: number;
  readonly supportBundleEnabled: boolean;
  readonly includeConfigSnapshot: boolean;
  readonly includeRecentLogs: boolean;
  readonly includeAuditExport: boolean;
  readonly recentLogsMinutes: number;
};

export type SupportBundleManifest = {
  readonly generatedAt: string;
  readonly requestId: string;
  readonly actorUserId: string;
  readonly flags: {
    readonly includeConfigSnapshot: boolean;
    readonly includeRecentLogs: boolean;
    readonly includeAuditExport: boolean;
    readonly recentLogsMinutes: number;
  };
  readonly parts: readonly string[];
  /** W9.18: the exact immutable scope approved for this archive. */
  readonly scope?: readonly string[];
  /** W9.20: exact approved audit selection and integrity summary for `audit-export.json`. */
  readonly auditExport:
    | null
    | (AuditLogSupportBundleSnapshotSummary & {
        readonly selection: SupportBundleAuditSelection;
      });
  /** W9.19: disclosed config allowlist and categories intentionally omitted. */
  readonly redactions: {
    readonly configSnapshot: null | {
      readonly includedSettingKeys: readonly string[];
      readonly omittedCategories: readonly string[];
    };
  };
};

export type SupportBundleArchive = {
  readonly fileName: string;
  readonly contentType: string;
  readonly stream: Readable;
  readonly cleanup: () => Promise<void>;
};

/** Server-observed outcome of the HTTP response that carries an approved archive. */
export type SupportBundleExportDeliveryOutcome =
  | {
      readonly outcome: 'downloaded';
      readonly bytes: number;
      readonly durationMs: number;
    }
  | {
      readonly outcome: 'failed';
      readonly reason:
        | 'download_stream_failed'
        | 'download_timed_out'
        | 'download_audit_failed';
      readonly bytes: number;
    }
  | { readonly outcome: 'interrupted'; readonly bytes: number };

/** Internal-only callbacks; they are not serialized into the HTTP response body. */
export type SupportBundleExportArchive = SupportBundleArchive & {
  readonly recordDeliveryStarted: () => Promise<void>;
  readonly recordDeliveryOutcome: (
    outcome: SupportBundleExportDeliveryOutcome,
  ) => Promise<void>;
};
