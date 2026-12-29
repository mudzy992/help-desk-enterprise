import {
  supportBundleAuditExportFileName,
  supportBundleConfigSnapshotFileName,
  supportBundleManifestFileName,
  supportBundleRecentLogsFileName,
} from './observability.constants';
import type { AuditLogSupportBundleSnapshotSummary } from '../audit-log/audit-log.support-bundle-snapshot.types';
import type { SupportBundleConfiguration, SupportBundleManifest } from './observability.types';
import type { SupportBundleAuditSelection } from './support-bundle-audit-policy';
import type { SupportBundleExportScope } from './support-bundle-export-policy';
import {
  supportBundleConfigRedactedCategories,
  supportBundleConfigSettingAllowlist,
} from './support-bundle-content-allowlist';

export function listSupportBundleParts(input: {
  readonly includeConfigSnapshot: boolean;
  readonly includeAuditExport: boolean;
  readonly includeRecentLogs: boolean;
}): readonly string[] {
  const parts = [supportBundleManifestFileName];
  if (input.includeConfigSnapshot) {
    parts.push(supportBundleConfigSnapshotFileName);
  }
  if (input.includeAuditExport) {
    parts.push(supportBundleAuditExportFileName);
  }
  if (input.includeRecentLogs) {
    parts.push(supportBundleRecentLogsFileName);
  }
  return parts;
}

export function createSupportBundleManifest(input: {
  readonly generatedAt: Date;
  readonly requestId: string;
  readonly actorUserId: string;
  readonly configuration: SupportBundleConfiguration;
  readonly parts: readonly string[];
  readonly scope?: readonly SupportBundleExportScope[];
  readonly auditExport?:
    | null
    | (AuditLogSupportBundleSnapshotSummary & {
        readonly selection: SupportBundleAuditSelection;
      });
}): SupportBundleManifest {
  return {
    generatedAt: input.generatedAt.toISOString(),
    requestId: input.requestId,
    actorUserId: input.actorUserId,
    flags: {
      includeConfigSnapshot: input.configuration.includeConfigSnapshot,
      includeRecentLogs: input.configuration.includeRecentLogs,
      includeAuditExport: input.configuration.includeAuditExport,
      recentLogsMinutes: input.configuration.recentLogsMinutes,
    },
    parts: input.parts,
    ...(input.scope === undefined ? {} : { scope: [...input.scope] }),
    auditExport: input.auditExport ?? null,
    redactions: {
      configSnapshot: input.configuration.includeConfigSnapshot
        ? {
            includedSettingKeys: [...supportBundleConfigSettingAllowlist],
            omittedCategories: [...supportBundleConfigRedactedCategories],
          }
        : null,
    },
  };
}
