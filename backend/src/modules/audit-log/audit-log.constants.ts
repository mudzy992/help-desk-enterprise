export const auditLogGenesisHash = '0'.repeat(64);

export const auditLogChainLockKey = 871_001;
export const auditLogMaintenanceLockKey = 871_000;

export const defaultAuditHashAlgorithm = 'sha256';

export const allowedAuditHashAlgorithms = ['sha256', 'sha384', 'sha512'] as const;

export const allowedAuditExportFormats = ['csv', 'json'] as const;

export const auditLogListDefaultTake = 50;

export const auditLogListMaxTake = 200;

export const auditOpaqueIdMaxLength = 128;
export const auditOpaqueIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
export const auditCursorMaxLength = 256;
export const auditCursorPattern = /^[A-Za-z0-9_-]+$/u;

/** Hard upper bound for one export/verification database page. */
export const auditLogStreamPageSize = 500;
/** Legacy newest-record snapshot cap; support-bundle export uses the stricter scoped limits below. */
export const auditLogSnapshotMaxRecords = 5_000;

/** Hard bounds for the filtered, integrity-summarized support-bundle audit part (W9.20). */
export const auditLogSupportBundleSnapshotLimits = Object.freeze({
  maximumDateRangeDays: 31,
  maximumRecords: 1_000,
  maximumSerializedBytes: 8 * 1024 * 1024,
  maximumMetadataBytes: 4 * 1024 * 1024,
  maximumRecordMetadataBytes: 256 * 1024,
  pageSize: 100,
});

export const auditLogActions = {
  policyPackApply: 'policy_pack.apply',
  policyPackUnapply: 'policy_pack.unapply',
  ticketConfidentialViewed: 'ticket_confidential_viewed',
  ticketConfidentialDenied: 'ticket_confidential_denied',
  ticketConfidentialBreakGlass: 'ticket_confidential_break_glass',
  ticketBulkExecute: 'ticket_bulk.execute',
  ticketForwarded: 'ticket.forwarded',
  ticketMessageCreated: 'ticket.message_created',
  ticketPriorityOverridden: 'ticket.priority_overridden',
  ticketMerged: 'ticket.merged',
  ticketUnmerged: 'ticket.unmerged',
  ticketsExport: 'tickets.export',
  auditExport: 'audit.export',
  reportsExport: 'reports.export',
  supportBundleExport: 'support_bundle.export',
  supportBundleExportRequested: 'support_bundle.export_requested',
  supportBundleExportApproved: 'support_bundle.export_approved',
  supportBundleExportStarted: 'support_bundle.export_started',
  supportBundleExportFailed: 'support_bundle.export_failed',
  supportBundleExportInterrupted: 'support_bundle.export_interrupted',
  supportBundleExportDownloadStarted: 'support_bundle.export_download_started',
  supportBundleExportDownloaded: 'support_bundle.export_downloaded',
  supportBundleExportDownloadFailed: 'support_bundle.export_download_failed',
  supportBundleExportDownloadInterrupted: 'support_bundle.export_download_interrupted',
  notificationReceipt: 'notification.receipt',
  ticketRemoteAcknowledged: 'ticket.remote.acknowledged',
  rolePermissionReplace: 'role_permission.replace',
  userRoleAssign: 'user_role.assign',
  userRoleRemove: 'user_role.remove',
  userCreated: 'user.created',
  userUpdated: 'user.updated',
  userDeleted: 'user.deleted',
  userPasswordReset: 'user.password_reset',
  userPasswordResetRejected: 'user.password_reset_rejected',
  userDirectoryUnlinked: 'user.directory_unlinked',
  organizationalUnitCreated: 'organizational_unit.created',
  organizationalUnitUpdated: 'organizational_unit.updated',
  organizationalUnitDeleted: 'organizational_unit.deleted',
  groupCreated: 'group.created',
  groupUpdated: 'group.updated',
  groupDeleted: 'group.deleted',
  groupMemberAdded: 'group.member_added',
  groupMemberRemoved: 'group.member_removed',
  emailTemplateTestSent: 'email_template.test_sent',
  userEntraBound: 'user.entra_bound',
  userEntraJitProvisioned: 'user.entra_jit_provisioned',
  userEntraBindingRejected: 'user.entra_binding_rejected',
  // Paket 2.1: account security
  authMfaEnrolled: 'auth.mfa_enrolled',
  authMfaDisabled: 'auth.mfa_disabled',
  authMfaReset: 'auth.mfa_reset',
  authMfaRecoveryUsed: 'auth.mfa_recovery_used',
  authMfaRecoveryRegenerated: 'auth.mfa_recovery_regenerated',
  authMfaFailed: 'auth.mfa_failed',
  // Paket 5.4.0-a (M1): passkey as a second factor next to TOTP.
  authMfaPasskeyEnrolled: 'auth.mfa_passkey_enrolled',
  authMfaPasskeyRemoved: 'auth.mfa_passkey_removed',
  // W2.21 (`BA-authentication-08`): a cloned authenticator was detected; only the
  // affected credential is revoked, and the audit keeps the incident snapshot.
  authMfaPasskeyCloneDetected: 'auth.mfa_passkey_clone_detected',
  // Paket 5.4.0-b (M2): the admin retuned the login rate limits.
  authRateLimitsChanged: 'auth.rate_limits_changed',
  authSessionRevoked: 'auth.session_revoked',
  authSessionsRevokedAll: 'auth.sessions_revoked_all',
  // W2.22 (`BA-users-03`): deactivate / directory link / unlink moved the account's
  // authentication boundary; the entry names the transition and what it cut off.
  authSecurityTransitionApplied: 'auth.security_transition_applied',
  authorizationSuperAdminBypass: 'authorization.super_admin_bypass',
  // Paket 2.2: an administrator reset a user's notification preferences.
  notificationPreferencesReset: 'notification.preferences.reset',
  authPasswordChanged: 'auth.password_changed',
  authPasswordExpired: 'auth.password_expired',
  // Paket 5.4.0-d (M6): only real credential rejections — never a 429, a
  // validation error or a network/HIBP problem. The entry carries versioned
  // HMAC key identifiers, never a raw or masked e-mail or a raw IP.
  authLoginFailed: 'auth.login_failed',
  // Paket 5.4.0-d (M6): an administrator reset issued a temporary password and
  // the account must change it at the next sign-in.
  authPasswordResetMustChange: 'auth.password_reset_must_change',
  // Paket 5.4.0-d (M6): SuperAdmin forced every local account to change its
  // password and revoked the remaining sessions in one aggregate action.
  authAdminBulkPasswordReset: 'auth.admin_bulk_password_reset',
  directoryTestConnection: 'directory.test_connection',
  directoryDryRun: 'directory.dry_run',
  directorySyncApplied: 'directory.sync_applied',
  directorySyncAborted: 'directory.sync_aborted',
  /**
   * W2.35b: a row of the **manually maintained directory catalog** is not an
   * `OrganizationalUnit` — it is installation-level metadata that a later read
   * may materialize into one (`materialize-directory-read.ts`). Auditing it as
   * `organizational_unit.created` claimed an OU identity that did not exist yet,
   * and the entity-scoped policy rejected the row, so creation failed with a 500.
   */
  directoryCatalogUnitCreated: 'directory.catalog_organizational_unit.created',
  directoryCatalogUnitUpdated: 'directory.catalog_organizational_unit.updated',
  directoryCatalogUnitDeleted: 'directory.catalog_organizational_unit.deleted',
  // Paket 2.5: trends, PDF and scheduled reports.
  reportTrendsExported: 'report.trends.exported',
  /**
   * W7.108 (BA-reports-18): a preview returns the same personal rows as an
   * export, so it is a **read audit** and not high-volume telemetry — without
   * it the audited export could be bypassed row by row.
   */
  reportPackPreviewed: 'report.pack.previewed',
  /**
   * W7.107 (BA-reports-17): the print button only states an intent — the
   * browser renders the document and the server never sees it, so this event
   * must not be read as proof that a PDF was produced. `metadata.renderer` and
   * `metadata.artifactStored` carry that limit explicitly.
   */
  reportPdfPrintIntent: 'report.pdf.print_intent',
  /**
   * Historical only: rows written before W7.107 claimed a finished export. The
   * action is kept registered so old rows keep resolving, filtering and
   * translating, but nothing writes it any more.
   */
  reportPdfExported: 'report.pdf.exported',
  reportScheduleCreated: 'report.schedule.created',
  reportScheduleUpdated: 'report.schedule.updated',
  reportScheduleDeleted: 'report.schedule.deleted',
  reportScheduleSent: 'report.schedule.sent',
  reportScheduleTestSent: 'report.schedule.test_sent',
  // Paket 2.6: zaštita ličnih podataka.
  privacyRequestCreated: 'privacy.request.created',
  privacyRequestUpdated: 'privacy.request.updated',
  privacyRequestExtended: 'privacy.request.extended',
  privacyRequestClosed: 'privacy.request.closed',
  privacyExportRequested: 'privacy.export.requested',
  // W3.49 (`BA-privacy-06`): an attempt and a delivery are different events, and a
  // failed delivery is neither of them pretending to be the other.
  privacyExportDownloadAttempted: 'privacy.export.download_attempted',
  privacyExportDownloaded: 'privacy.export.downloaded',
  privacyExportDownloadFailed: 'privacy.export.download_failed',
  privacyErasureRequested: 'privacy.erasure.requested',
  privacyErasureApproved: 'privacy.erasure.approved',
  privacyErasureCancelled: 'privacy.erasure.cancelled',
  privacySubjectAnonymized: 'privacy.subject.anonymized',
  privacyRetentionRun: 'privacy.retention.run',
  privacyLegalHoldSet: 'privacy.legal_hold.set',
  privacyLegalHoldCleared: 'privacy.legal_hold.cleared',
  auditRedacted: 'audit.redacted',
  // Rotacija tajni: MFA tajne ponovo šifrovane novim MFA_ENCRYPTION_KEY (CLI secrets.js).
  securityMfaSecretsReencrypted: 'security.mfa_secrets.reencrypted',
  // W3.24: settings secret values re-written under the current encryption key (CLI secrets.js).
  securitySettingsSecretsReencrypted: 'security.settings_secrets.reencrypted',
  // W3.45: the audit-webhook signing key the export started using (id only, never the secret).
  securityAuditWebhookKeyRotated: 'security.audit_webhook.key_rotated',
  auditRetentionPurged: 'audit.retention.purged',
  // Paket 2.7: alarms (acknowledge, silence, test, DLQ baseline).
  opsAlertAcknowledged: 'ops.alert.acknowledged',
  opsAlertsSilenced: 'ops.alerts.silenced',
  opsAlertsUnsilenced: 'ops.alerts.unsilenced',
  opsAlertTestSent: 'ops.alert.test_sent',
  opsDlqBaselineAcknowledged: 'ops.dlq.baseline_acknowledged',
  integrationJobRetried: 'integration.job.retried',
  // Paket 2.7: status page incidents (§8.3).
  statusIncidentCreated: 'status.incident.created',
  statusIncidentEdited: 'status.incident.edited',
  statusIncidentUpdatePosted: 'status.incident.update_posted',
  statusIncidentResolved: 'status.incident.resolved',
  statusIncidentTicketLinked: 'status.incident.ticket_linked',
  statusIncidentTicketUnlinked: 'status.incident.ticket_unlinked',
  // Paket 2.9 (K3): on-call.
  onCallScheduleSaved: 'oncall.schedule.saved',
  onCallScheduleDeleted: 'oncall.schedule.deleted',
  onCallOverrideCreated: 'oncall.override.created',
  onCallOverrideDeleted: 'oncall.override.deleted',
  onCallSwapRequested: 'oncall.swap.requested',
  onCallSwapAccepted: 'oncall.swap.accepted',
  onCallSwapDeclined: 'oncall.swap.declined',
  onCallSwapCancelled: 'oncall.swap.cancelled',
  onCallCalendarTokenRotated: 'oncall.calendar_token.rotated',
  onCallCalendarTokenRevoked: 'oncall.calendar_token.revoked',
  onCallEscalationNotified: 'oncall.escalation.notified',
  slaEscalationAudienceEmpty: 'sla.escalation.audience_empty',
  // Paket 2.9 (K2): announcements.
  announcementCreated: 'announcement.created',
  announcementUpdated: 'announcement.updated',
  announcementPublished: 'announcement.published',
  announcementWithdrawn: 'announcement.withdrawn',
  announcementDeleted: 'announcement.deleted',
  announcementReminded: 'announcement.reminded',
  announcementReportExported: 'announcement.report.exported',
  // Paket 3.2: CMDB (sensitive actions; the full history is AssetEvent).
  assetTypeSaved: 'asset.type.saved',
  assetLocationSaved: 'asset.location.saved',
  assetRetired: 'asset.retired',
  assetDisposed: 'asset.disposed',
  assetDeleted: 'asset.deleted',
  assetImportApplied: 'asset.import.applied',
  assetExported: 'asset.exported',
  assetTicketLinked: 'asset.ticket.linked',
  assetTicketUnlinked: 'asset.ticket.unlinked',
  assetLicenseCreated: 'asset.license.created',
  assetLicenseUpdated: 'asset.license.updated',
  assetLicenseDeleted: 'asset.license.deleted',
  assetLicenseAssigned: 'asset.license.assigned',
  assetLicenseReleased: 'asset.license.released',
  assetLicenseKeyRevealed: 'asset.license.key_revealed',
  assetLicenseSaved: 'asset.license.saved',
  assetContractCreated: 'asset.contract.created',
  assetContractUpdated: 'asset.contract.updated',
  assetContractDeleted: 'asset.contract.deleted',
  assetContractItemAdded: 'asset.contract.item_added',
  assetContractItemRemoved: 'asset.contract.item_removed',
  assetContractSaved: 'asset.contract.saved',
  assetDirectorySyncDryRun: 'asset.directory_sync.dry_run',
  assetDirectorySyncApplied: 'asset.directory_sync.applied',
  assetTransferIssued: 'asset.transfer.issued',
  assetTransferCancelled: 'asset.transfer.cancelled',
  assetTransferSigned: 'asset.transfer.signed',
  assetTransferTemplateUploaded: 'asset.transfer.template_uploaded',
  assetSignatorySaved: 'asset.signatory.saved',
  configVersionActivated: 'config_version.activate',
  configVersionRolledBack: 'config_version.rollback',
  // W3.64 (`BA-config-versioning-12`): a shadow run is a recorded event, not a
  // computation that vanishes when the browser tab closes.
  configVersionShadowed: 'config_version.shadow',
  configVersionExported: 'config_version.export',
  configVersionImported: 'config_version.import',
  /**
   * W3.92 (`BA-config-versioning-19`): the control plane's own history.
   *
   * Before this package a version could be created, validated, read and diffed
   * without a single audit row: "who made this candidate" was answered by
   * `createdByUserId` on the row (a column the retention policy anonymizes), and
   * "who looked at the configuration" was not answered at all. The four actions
   * below close that - creation, validation result, content reads, and refused
   * attempts - without turning every metadata GET into an audit flood.
   */
  configVersionCreated: 'config_version.create',
  configVersionValidated: 'config_version.validate',
  /** A read that returns snapshot **content** (diff, apply plan, package preview). */
  configVersionContentRead: 'config_version.content_read',
  /** A mutation the module refused; the reason is the error code the caller saw. */
  configVersionAttemptRefused: 'config_version.attempt_refused',
  // Paket 3.3: problem management.
  problemCreated: 'problem.created',
  /** W7.30: the general edit and the claim are canonical audit events too. */
  problemUpdated: 'problem.updated',
  problemClaimed: 'problem.claimed',
  problemStatusChanged: 'problem.status_changed',
  problemClosed: 'problem.closed',
  problemCancelled: 'problem.cancelled',
  problemReopened: 'problem.reopened',
  problemKnowledgeArticleCreated: 'problem.knowledge_article_created',
  /** W7.28: the handover trail of a problem group change. */
  problemHandoffRequested: 'problem.handoff_requested',
  problemHandoffAccepted: 'problem.handoff_accepted',
  problemHandoffRejected: 'problem.handoff_rejected',
  problemHandoffCancelled: 'problem.handoff_cancelled',
  problemTicketsResolved: 'problem.tickets_resolved',
  // Paket 3.4: change management.
  changeCreated: 'change.created',
  changeStatusChanged: 'change.status_changed',
  changeApprovalRecorded: 'change.approval_recorded',
  changeTemplateSaved: 'change.template_saved',
  /** W7.67: a general edit and a claim are canonical audit events too. */
  changeUpdated: 'change.updated',
  changeClaimed: 'change.claimed',
  // Paket 2.9 (K1): knowledge portal.
  knowledgeCategoryCreated: 'knowledge.category.created',
  knowledgeCategoryUpdated: 'knowledge.category.updated',
  knowledgeCategoryArchived: 'knowledge.category.archived',
  knowledgeCategoryRestored: 'knowledge.category.restored',
  knowledgeArticleDraftedFromReply: 'knowledge.article.drafted_from_reply',
  /** Val 2 (M14/B1): pri upisu članka iz odgovora server je morao zamijeniti lične podatke. */
  knowledgeArticleReplyRedacted: 'knowledge.article.reply_redacted',
  /**
   * W7.88 (BA-knowledge-base-15): the tombstone of a hard delete. The row and its
   * feedback/views are gone, so this entry is the only content-free record that the
   * slug existed, who retired it and what the counters were.
   */
  knowledgeArticleDeleted: 'knowledge.article.deleted',
  /**
   * W7.91 (BA-knowledge-base-18): a curator marked a reader's "what is missing" comment as handled. The
   * action exists because the row alone could not prove who did it: two parallel clicks used to overwrite
   * `commentResolvedAt` silently, and the audit row is what survives that and a later user deletion.
   */
  knowledgeCommentResolved: 'knowledge.feedback.comment_resolved',
  /**
   * W1.5 (`BA-xcut-08`): an operator ran a destructive CLI against a named
   * database. The CLI used to print to stdout and leave nothing behind, so a
   * hard delete of demo/seed data was indistinguishable from a delete that never
   * happened. `outcome` separates the authorization to start from the counts the
   * run actually committed.
   */
  cliCommandExecuted: 'cli.command.executed',
} as const;

export const auditLogEntityTypes = {
  policyPack: 'policy_pack',
  ticket: 'ticket',
  ticketBulk: 'ticket_bulk',
  ticketExport: 'ticket_export',
  auditLog: 'audit_log',
  configVersion: 'config_version',
  /** W3.92: an imported/exported package has its own identity (the anti-replay key). */
  configPackage: 'config_package',
  supportBundle: 'support_bundle',
  reportPack: 'report_pack',
  notification: 'notification',
  role: 'role',
  userRole: 'user_role',
  emailTemplate: 'email_template',
  user: 'user',
  authorization: 'authorization',
  // Paket 5.4.0-d (M6): a security event that is not tied to one entity row —
  // `auth.login_failed` carries pseudonymous key digests as its entity id.
  authEvent: 'auth_event',
  organizationalUnit: 'organizational_unit',
  group: 'group',
  directorySyncRun: 'directory_sync_run',
  /** W2.35b: one row of the manual directory catalog (see the action above). */
  directoryCatalogEntry: 'directory_catalog_entry',
  reportTrends: 'report_trends',
  reportSchedule: 'report_schedule',
  // Paket 2.6
  dataSubjectRequest: 'data_subject_request',
  privacyExport: 'privacy_export',
  privacyErasure: 'privacy_erasure',
  retentionRun: 'retention_run',
  securityKey: 'security_key',
  // Paket 2.7
  opsAlert: 'ops_alert',
  opsMonitoring: 'ops_monitoring',
  integrationJob: 'integration_job',
  statusIncident: 'status_incident',
  // Paket 2.9
  onCallSchedule: 'on_call_schedule',
  announcement: 'announcement',
  knowledgeCategory: 'knowledge_category',
  knowledgeArticle: 'knowledge_article',
  /** W7.91: the feedback row a comment lives on. */
  knowledgeFeedback: 'knowledge_feedback',
  /** W1.5: the invocation itself — `entityId` is command@environment:fingerprint. */
  cliCommand: 'cli_command',
  // Paket 3.2
  asset: 'asset',
  assetType: 'asset_type',
  assetLocation: 'asset_location',
  softwareLicense: 'software_license',
  assetContract: 'asset_contract',
  assetImport: 'asset_import',
  assetTransfer: 'asset_transfer',
  assetSignatory: 'asset_signatory',
  // Paket 3.3
  problem: 'problem',
  change: 'change',
  changeTemplate: 'change_template',
} as const;

export const auditLogErrorCodes = {
  exportDisabled: 'AUDIT_EXPORT_DISABLED',
  verifyDisabled: 'AUDIT_VERIFY_DISABLED',
  formatNotAllowed: 'AUDIT_EXPORT_FORMAT_NOT_ALLOWED',
  hashAlgorithmUnsupported: 'AUDIT_HASH_ALGORITHM_UNSUPPORTED',
  organizationalUnitNotFound: 'AUDIT_ORGANIZATIONAL_UNIT_NOT_FOUND',
  invalidCursor: 'AUDIT_INVALID_CURSOR',
  // W2.52 (`BA-security-08`): the request as a whole is outside the journal's budget.
  invalidQuery: 'AUDIT_INVALID_QUERY',
  // W2.52: a page token cannot be verified because the signing key is unavailable.
  cursorUnavailable: 'AUDIT_CURSOR_UNAVAILABLE',
  forbidden: 'FORBIDDEN',
} as const;

export type AuditLogErrorCode = (typeof auditLogErrorCodes)[keyof typeof auditLogErrorCodes];

export const auditLogErrorMessages: Record<
  (typeof auditLogErrorCodes)[keyof typeof auditLogErrorCodes],
  string
> = {
  AUDIT_EXPORT_DISABLED: 'Audit export is disabled',
  AUDIT_VERIFY_DISABLED: 'Tamper-evident audit verification is disabled',
  AUDIT_EXPORT_FORMAT_NOT_ALLOWED: 'The requested audit export format is not allowed',
  AUDIT_HASH_ALGORITHM_UNSUPPORTED: 'The configured audit hash algorithm is not supported',
  AUDIT_ORGANIZATIONAL_UNIT_NOT_FOUND: 'The requested organizational unit was not found',
  AUDIT_INVALID_CURSOR: 'The audit cursor is malformed, unsupported, or outside its bounds',
  AUDIT_INVALID_QUERY: 'The audit query is malformed or outside its bounds',
  AUDIT_CURSOR_UNAVAILABLE: 'Audit pagination is temporarily unavailable',
  FORBIDDEN: 'Authorization failed',
};

export const auditLogExportColumns = [
  'id',
  'createdAt',
  'action',
  'entityType',
  'entityId',
  'actorUserId',
  'organizationalUnitId',
  'requestId',
  'previousHash',
  'hash',
  'metadata',
] as const;
