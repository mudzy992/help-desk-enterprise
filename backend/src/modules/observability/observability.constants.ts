export const observabilityErrorCodes = {
  disabled: 'SUPPORT_BUNDLE_DISABLED',
  forbidden: 'FORBIDDEN',
  invalidConfiguration: 'SUPPORT_BUNDLE_INVALID_CONFIGURATION',
  busy: 'SUPPORT_BUNDLE_BUSY',
  rateLimited: 'SUPPORT_BUNDLE_RATE_LIMITED',
  sizeLimitExceeded: 'SUPPORT_BUNDLE_SIZE_LIMIT_EXCEEDED',
  timedOut: 'SUPPORT_BUNDLE_TIMED_OUT',
  admissionUnavailable: 'SUPPORT_BUNDLE_ADMISSION_UNAVAILABLE',
  invalidReason: 'SUPPORT_BUNDLE_REASON_INVALID',
  invalidScope: 'SUPPORT_BUNDLE_SCOPE_INVALID',
  invalidAuditSelection: 'SUPPORT_BUNDLE_AUDIT_SELECTION_INVALID',
  auditIntegrityFailed: 'SUPPORT_BUNDLE_AUDIT_INTEGRITY_FAILED',
  auditSnapshotChanged: 'SUPPORT_BUNDLE_AUDIT_SNAPSHOT_CHANGED',
  scopeUnavailable: 'SUPPORT_BUNDLE_SCOPE_UNAVAILABLE',
  requestPending: 'SUPPORT_BUNDLE_REQUEST_PENDING',
  approvalCapacity: 'SUPPORT_BUNDLE_APPROVAL_CAPACITY_REACHED',
  requestNotFound: 'SUPPORT_BUNDLE_REQUEST_NOT_FOUND',
  requestExpired: 'SUPPORT_BUNDLE_REQUEST_EXPIRED',
  approvalRequired: 'SUPPORT_BUNDLE_APPROVAL_REQUIRED',
  approverMustDiffer: 'SUPPORT_BUNDLE_APPROVER_MUST_DIFFER',
  requestNotOwned: 'SUPPORT_BUNDLE_REQUEST_NOT_OWNED',
  scopeMismatch: 'SUPPORT_BUNDLE_SCOPE_MISMATCH',
  requestAlreadyConsumed: 'SUPPORT_BUNDLE_REQUEST_ALREADY_CONSUMED',
  requestStorageUnavailable: 'SUPPORT_BUNDLE_REQUEST_STORAGE_UNAVAILABLE',
} as const;

export type ObservabilityErrorCode =
  (typeof observabilityErrorCodes)[keyof typeof observabilityErrorCodes];

export const observabilityErrorMessages: Record<ObservabilityErrorCode, string> = {
  SUPPORT_BUNDLE_DISABLED: 'Support bundle export is disabled',
  FORBIDDEN: 'Authorization failed',
  SUPPORT_BUNDLE_INVALID_CONFIGURATION: 'Support bundle configuration is invalid',
  SUPPORT_BUNDLE_BUSY: 'A support bundle export is already in progress',
  SUPPORT_BUNDLE_RATE_LIMITED: 'Support bundle export rate limit was exceeded',
  SUPPORT_BUNDLE_SIZE_LIMIT_EXCEEDED: 'Support bundle export exceeded its configured size limit',
  SUPPORT_BUNDLE_TIMED_OUT: 'Support bundle export exceeded its time limit',
  SUPPORT_BUNDLE_ADMISSION_UNAVAILABLE: 'Support bundle export is temporarily unavailable',
  SUPPORT_BUNDLE_REASON_INVALID: 'A support bundle export reason is required',
  SUPPORT_BUNDLE_SCOPE_INVALID: 'The requested support bundle scope is invalid',
  SUPPORT_BUNDLE_AUDIT_SELECTION_INVALID:
    'The audit date or organizational-unit selection is invalid',
  SUPPORT_BUNDLE_AUDIT_INTEGRITY_FAILED:
    'A selected audit record failed integrity verification; the bundle was not created',
  SUPPORT_BUNDLE_AUDIT_SNAPSHOT_CHANGED:
    'The selected audit snapshot changed while the bundle was being generated',
  SUPPORT_BUNDLE_SCOPE_UNAVAILABLE: 'One or more requested support bundle sections are disabled',
  SUPPORT_BUNDLE_REQUEST_PENDING: 'This administrator already has an open support bundle request',
  SUPPORT_BUNDLE_APPROVAL_CAPACITY_REACHED: 'Support bundle approval capacity is temporarily full',
  SUPPORT_BUNDLE_REQUEST_NOT_FOUND: 'Support bundle request was not found',
  SUPPORT_BUNDLE_REQUEST_EXPIRED: 'Support bundle request or approval expired',
  SUPPORT_BUNDLE_APPROVAL_REQUIRED: 'A second SuperAdmin approval is required before download',
  SUPPORT_BUNDLE_APPROVER_MUST_DIFFER:
    'The requester cannot approve their own support bundle request',
  SUPPORT_BUNDLE_REQUEST_NOT_OWNED: 'Only the requesting SuperAdmin may download this bundle',
  SUPPORT_BUNDLE_SCOPE_MISMATCH: 'The approval scope does not match the requested bundle scope',
  SUPPORT_BUNDLE_REQUEST_ALREADY_CONSUMED:
    'The support bundle request has already been used or changed',
  SUPPORT_BUNDLE_REQUEST_STORAGE_UNAVAILABLE:
    'Support bundle approval storage is temporarily unavailable',
};

export const supportBundleManifestFileName = 'manifest.json';
export const supportBundleConfigSnapshotFileName = 'config-snapshot.json';
export const supportBundleAuditExportFileName = 'audit-export.json';
export const supportBundleRecentLogsFileName = 'recent-logs.jsonl';
