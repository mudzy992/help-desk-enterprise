export const observabilityErrorCodes = {
  disabled: 'SUPPORT_BUNDLE_DISABLED',
  forbidden: 'FORBIDDEN',
  invalidConfiguration: 'SUPPORT_BUNDLE_INVALID_CONFIGURATION',
  busy: 'SUPPORT_BUNDLE_BUSY',
  rateLimited: 'SUPPORT_BUNDLE_RATE_LIMITED',
  sizeLimitExceeded: 'SUPPORT_BUNDLE_SIZE_LIMIT_EXCEEDED',
  timedOut: 'SUPPORT_BUNDLE_TIMED_OUT',
  admissionUnavailable: 'SUPPORT_BUNDLE_ADMISSION_UNAVAILABLE',
} as const;

export type ObservabilityErrorCode =
  (typeof observabilityErrorCodes)[keyof typeof observabilityErrorCodes];

export const observabilityErrorMessages: Record<ObservabilityErrorCode, string> =
  {
    SUPPORT_BUNDLE_DISABLED: 'Support bundle export is disabled',
    FORBIDDEN: 'Authorization failed',
    SUPPORT_BUNDLE_INVALID_CONFIGURATION:
      'Support bundle configuration is invalid',
    SUPPORT_BUNDLE_BUSY: 'A support bundle export is already in progress',
    SUPPORT_BUNDLE_RATE_LIMITED:
      'Support bundle export rate limit was exceeded',
    SUPPORT_BUNDLE_SIZE_LIMIT_EXCEEDED:
      'Support bundle export exceeded its configured size limit',
    SUPPORT_BUNDLE_TIMED_OUT: 'Support bundle export exceeded its time limit',
    SUPPORT_BUNDLE_ADMISSION_UNAVAILABLE:
      'Support bundle export is temporarily unavailable',
  };

export const supportBundleManifestFileName = 'manifest.json';
export const supportBundleConfigSnapshotFileName = 'config-snapshot.json';
export const supportBundleAuditExportFileName = 'audit-export.json';
export const supportBundleRecentLogsFileName = 'recent-logs.jsonl';
