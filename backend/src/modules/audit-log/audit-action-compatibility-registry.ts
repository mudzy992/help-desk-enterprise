import { auditLogActions, auditLogEntityTypes } from './audit-log.constants';

export type AuditActionCompatibility = Readonly<{ schemaVersion: number; entityTypes: ReadonlySet<string>; extension: boolean }>;
function compatibility(entityTypes: readonly string[], schemaVersion = 1): AuditActionCompatibility {
  return Object.freeze({ schemaVersion, entityTypes: new Set(entityTypes), extension: false });
}

/** Closed action -> entity/schema contract. Extensions must be declared in the static registry below. */
export const auditActionCompatibilityRegistry: Readonly<Record<string, AuditActionCompatibility>> = Object.freeze({
  [auditLogActions.policyPackApply]: compatibility([auditLogEntityTypes.policyPack]),
  [auditLogActions.policyPackUnapply]: compatibility([auditLogEntityTypes.policyPack]),
  [auditLogActions.ticketConfidentialViewed]: compatibility([auditLogEntityTypes.ticket]),
  [auditLogActions.ticketConfidentialDenied]: compatibility([auditLogEntityTypes.ticket]),
  [auditLogActions.ticketConfidentialBreakGlass]: compatibility([auditLogEntityTypes.ticket]),
  [auditLogActions.ticketBulkExecute]: compatibility([auditLogEntityTypes.ticketBulk]),
  [auditLogActions.ticketForwarded]: compatibility([auditLogEntityTypes.ticket]),
  [auditLogActions.ticketMessageCreated]: compatibility([auditLogEntityTypes.ticket]),
  [auditLogActions.ticketPriorityOverridden]: compatibility([auditLogEntityTypes.ticket]),
  [auditLogActions.ticketMerged]: compatibility([auditLogEntityTypes.ticket]),
  [auditLogActions.ticketUnmerged]: compatibility([auditLogEntityTypes.ticket]),
  [auditLogActions.ticketsExport]: compatibility([auditLogEntityTypes.ticketExport]),
  [auditLogActions.auditExport]: compatibility([auditLogEntityTypes.auditLog]),
  [auditLogActions.reportsExport]: compatibility([auditLogEntityTypes.reportPack]),
  [auditLogActions.supportBundleExport]: compatibility([auditLogEntityTypes.supportBundle], 2),
  [auditLogActions.supportBundleExportRequested]: compatibility([auditLogEntityTypes.supportBundle], 2),
  [auditLogActions.supportBundleExportApproved]: compatibility([auditLogEntityTypes.supportBundle], 2),
  [auditLogActions.supportBundleExportStarted]: compatibility([auditLogEntityTypes.supportBundle]),
  [auditLogActions.supportBundleExportFailed]: compatibility([auditLogEntityTypes.supportBundle]),
  [auditLogActions.supportBundleExportInterrupted]: compatibility([auditLogEntityTypes.supportBundle]),
  [auditLogActions.supportBundleExportDownloadStarted]: compatibility([auditLogEntityTypes.supportBundle]),
  [auditLogActions.supportBundleExportDownloaded]: compatibility([auditLogEntityTypes.supportBundle]),
  [auditLogActions.supportBundleExportDownloadFailed]: compatibility([auditLogEntityTypes.supportBundle]),
  [auditLogActions.supportBundleExportDownloadInterrupted]: compatibility([auditLogEntityTypes.supportBundle]),
  [auditLogActions.notificationReceipt]: compatibility([auditLogEntityTypes.notification]),
  [auditLogActions.ticketRemoteAcknowledged]: compatibility([auditLogEntityTypes.ticket]),
  [auditLogActions.rolePermissionReplace]: compatibility([auditLogEntityTypes.role]),
  [auditLogActions.userRoleAssign]: compatibility([auditLogEntityTypes.userRole]),
  [auditLogActions.userRoleRemove]: compatibility([auditLogEntityTypes.userRole]),
  [auditLogActions.userCreated]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.userUpdated]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.userDeleted]: compatibility([auditLogEntityTypes.user], 2),
  [auditLogActions.userPasswordReset]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.userPasswordResetRejected]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.userDirectoryUnlinked]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.organizationalUnitCreated]: compatibility([auditLogEntityTypes.organizationalUnit]),
  [auditLogActions.organizationalUnitUpdated]: compatibility([auditLogEntityTypes.organizationalUnit]),
  [auditLogActions.organizationalUnitDeleted]: compatibility([auditLogEntityTypes.organizationalUnit]),
  [auditLogActions.groupCreated]: compatibility([auditLogEntityTypes.group]),
  [auditLogActions.groupUpdated]: compatibility([auditLogEntityTypes.group]),
  [auditLogActions.groupDeleted]: compatibility([auditLogEntityTypes.group]),
  [auditLogActions.groupMemberAdded]: compatibility([auditLogEntityTypes.group]),
  [auditLogActions.groupMemberRemoved]: compatibility([auditLogEntityTypes.group]),
  [auditLogActions.emailTemplateTestSent]: compatibility([auditLogEntityTypes.emailTemplate]),
  [auditLogActions.userEntraBound]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.userEntraJitProvisioned]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.userEntraBindingRejected]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.authMfaEnrolled]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.authMfaDisabled]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.authMfaReset]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.authMfaRecoveryUsed]: compatibility([auditLogEntityTypes.user], 2),
  [auditLogActions.authMfaRecoveryRegenerated]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.authMfaFailed]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.authMfaPasskeyEnrolled]: compatibility([auditLogEntityTypes.user], 2),
  [auditLogActions.authMfaPasskeyRemoved]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.authMfaPasskeyCloneDetected]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.authRateLimitsChanged]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.authSessionRevoked]: compatibility([auditLogEntityTypes.user], 2),
  [auditLogActions.authSessionsRevokedAll]: compatibility([auditLogEntityTypes.user], 2),
  [auditLogActions.authSecurityTransitionApplied]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.authorizationSuperAdminBypass]: compatibility([auditLogEntityTypes.authorization]),
  [auditLogActions.notificationPreferencesReset]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.authPasswordChanged]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.authPasswordExpired]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.authLoginFailed]: compatibility([auditLogEntityTypes.authEvent]),
  [auditLogActions.authPasswordResetMustChange]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.authAdminBulkPasswordReset]: compatibility([auditLogEntityTypes.user], 2),
  [auditLogActions.directoryTestConnection]: compatibility([auditLogEntityTypes.directorySyncRun]),
  [auditLogActions.directoryDryRun]: compatibility([auditLogEntityTypes.directorySyncRun]),
  [auditLogActions.directoryCatalogUnitCreated]: compatibility([
    auditLogEntityTypes.directoryCatalogEntry,
  ]),
  [auditLogActions.directoryCatalogUnitUpdated]: compatibility([
    auditLogEntityTypes.directoryCatalogEntry,
  ]),
  [auditLogActions.directoryCatalogUnitDeleted]: compatibility([
    auditLogEntityTypes.directoryCatalogEntry,
  ]),
  [auditLogActions.directorySyncApplied]: compatibility([auditLogEntityTypes.directorySyncRun]),
  [auditLogActions.directorySyncAborted]: compatibility([auditLogEntityTypes.directorySyncRun]),
  [auditLogActions.reportTrendsExported]: compatibility([auditLogEntityTypes.reportTrends]),
  [auditLogActions.reportPackPreviewed]: compatibility([auditLogEntityTypes.reportPack]),
  [auditLogActions.reportPdfPrintIntent]: compatibility([auditLogEntityTypes.reportTrends]),
  // Historical rows only (pre-W7.107); nothing writes this action any more.
  [auditLogActions.reportPdfExported]: compatibility([auditLogEntityTypes.reportTrends]),
  [auditLogActions.reportScheduleCreated]: compatibility([auditLogEntityTypes.reportSchedule]),
  [auditLogActions.reportScheduleUpdated]: compatibility([auditLogEntityTypes.reportSchedule]),
  [auditLogActions.reportScheduleDeleted]: compatibility([auditLogEntityTypes.reportSchedule]),
  [auditLogActions.reportScheduleSent]: compatibility([auditLogEntityTypes.reportSchedule]),
  [auditLogActions.reportScheduleTestSent]: compatibility([auditLogEntityTypes.reportSchedule]),
  [auditLogActions.privacyRequestCreated]: compatibility([auditLogEntityTypes.dataSubjectRequest]),
  [auditLogActions.privacyRequestUpdated]: compatibility([auditLogEntityTypes.dataSubjectRequest]),
  [auditLogActions.privacyRequestExtended]: compatibility([auditLogEntityTypes.dataSubjectRequest]),
  [auditLogActions.privacyRequestClosed]: compatibility([auditLogEntityTypes.dataSubjectRequest]),
  [auditLogActions.privacyExportRequested]: compatibility([auditLogEntityTypes.privacyExport]),
  [auditLogActions.privacyExportDownloadAttempted]: compatibility([auditLogEntityTypes.privacyExport]),
  [auditLogActions.privacyExportDownloaded]: compatibility([auditLogEntityTypes.privacyExport]),
  [auditLogActions.privacyExportDownloadFailed]: compatibility([auditLogEntityTypes.privacyExport]),
  [auditLogActions.privacyErasureRequested]: compatibility([auditLogEntityTypes.privacyErasure]),
  [auditLogActions.privacyErasureApproved]: compatibility([auditLogEntityTypes.privacyErasure]),
  [auditLogActions.privacyErasureCancelled]: compatibility([auditLogEntityTypes.privacyErasure]),
  [auditLogActions.privacySubjectAnonymized]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.privacyRetentionRun]: compatibility([auditLogEntityTypes.retentionRun]),
  [auditLogActions.privacyLegalHoldSet]: compatibility([auditLogEntityTypes.ticket, auditLogEntityTypes.user]),
  [auditLogActions.privacyLegalHoldCleared]: compatibility([auditLogEntityTypes.ticket, auditLogEntityTypes.user]),
  // W3.15 (`BA-privacy-04`): v2 replaces the capped id list with the chain epoch.
  [auditLogActions.auditRedacted]: compatibility([auditLogEntityTypes.privacyErasure], 2),
  [auditLogActions.cliCommandExecuted]: compatibility([auditLogEntityTypes.cliCommand], 2),
  [auditLogActions.securityMfaSecretsReencrypted]: compatibility([auditLogEntityTypes.securityKey]),
  // W3.24 (`BA-settings-01`): settings secret values re-written under the current key.
  [auditLogActions.securitySettingsSecretsReencrypted]: compatibility([auditLogEntityTypes.securityKey]),
  // W3.45 (`BA-security-audit-webhook-07`): the export changed signing key.
  [auditLogActions.securityAuditWebhookKeyRotated]: compatibility([auditLogEntityTypes.securityKey]),
  [auditLogActions.auditRetentionPurged]: compatibility([auditLogEntityTypes.auditLog]),
  [auditLogActions.opsAlertAcknowledged]: compatibility([auditLogEntityTypes.opsAlert]),
  [auditLogActions.opsAlertsSilenced]: compatibility([auditLogEntityTypes.opsMonitoring]),
  [auditLogActions.opsAlertsUnsilenced]: compatibility([auditLogEntityTypes.opsMonitoring]),
  [auditLogActions.opsAlertTestSent]: compatibility([auditLogEntityTypes.opsMonitoring]),
  [auditLogActions.opsDlqBaselineAcknowledged]: compatibility([auditLogEntityTypes.opsMonitoring]),
  [auditLogActions.integrationJobRetried]: compatibility([auditLogEntityTypes.integrationJob], 2),
  [auditLogActions.statusIncidentCreated]: compatibility([auditLogEntityTypes.statusIncident]),
  [auditLogActions.statusIncidentEdited]: compatibility([auditLogEntityTypes.statusIncident]),
  [auditLogActions.statusIncidentUpdatePosted]: compatibility([auditLogEntityTypes.statusIncident]),
  [auditLogActions.statusIncidentResolved]: compatibility([auditLogEntityTypes.statusIncident]),
  [auditLogActions.statusIncidentTicketLinked]: compatibility([auditLogEntityTypes.statusIncident]),
  [auditLogActions.statusIncidentTicketUnlinked]: compatibility([auditLogEntityTypes.statusIncident]),
  [auditLogActions.onCallScheduleSaved]: compatibility([auditLogEntityTypes.onCallSchedule]),
  [auditLogActions.onCallScheduleDeleted]: compatibility([auditLogEntityTypes.onCallSchedule]),
  [auditLogActions.onCallOverrideCreated]: compatibility([auditLogEntityTypes.onCallSchedule]),
  [auditLogActions.onCallOverrideDeleted]: compatibility([auditLogEntityTypes.onCallSchedule]),
  [auditLogActions.onCallSwapRequested]: compatibility([auditLogEntityTypes.onCallSchedule]),
  [auditLogActions.onCallSwapAccepted]: compatibility([auditLogEntityTypes.onCallSchedule]),
  [auditLogActions.onCallSwapDeclined]: compatibility([auditLogEntityTypes.onCallSchedule]),
  [auditLogActions.onCallSwapCancelled]: compatibility([auditLogEntityTypes.onCallSchedule]),
  [auditLogActions.onCallCalendarTokenRotated]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.onCallCalendarTokenRevoked]: compatibility([auditLogEntityTypes.user]),
  [auditLogActions.onCallEscalationNotified]: compatibility([auditLogEntityTypes.ticket]),
  [auditLogActions.slaEscalationAudienceEmpty]: compatibility([auditLogEntityTypes.ticket]),
  [auditLogActions.announcementCreated]: compatibility([auditLogEntityTypes.announcement]),
  [auditLogActions.announcementUpdated]: compatibility([auditLogEntityTypes.announcement]),
  [auditLogActions.announcementPublished]: compatibility([auditLogEntityTypes.announcement]),
  [auditLogActions.announcementWithdrawn]: compatibility([auditLogEntityTypes.announcement]),
  [auditLogActions.announcementDeleted]: compatibility([auditLogEntityTypes.announcement]),
  [auditLogActions.announcementReminded]: compatibility([auditLogEntityTypes.announcement]),
  [auditLogActions.announcementReportExported]: compatibility([auditLogEntityTypes.announcement]),
  [auditLogActions.assetTypeSaved]: compatibility([auditLogEntityTypes.assetType]),
  [auditLogActions.assetLocationSaved]: compatibility([auditLogEntityTypes.assetLocation], 2),
  [auditLogActions.assetRetired]: compatibility([auditLogEntityTypes.asset]),
  [auditLogActions.assetDisposed]: compatibility([auditLogEntityTypes.asset]),
  [auditLogActions.assetDeleted]: compatibility([auditLogEntityTypes.asset]),
  [auditLogActions.assetImportApplied]: compatibility([auditLogEntityTypes.assetImport]),
  [auditLogActions.assetExported]: compatibility([auditLogEntityTypes.asset]),
  [auditLogActions.assetTicketLinked]: compatibility([auditLogEntityTypes.asset]),
  [auditLogActions.assetTicketUnlinked]: compatibility([auditLogEntityTypes.asset]),
  [auditLogActions.assetLicenseCreated]: compatibility([auditLogEntityTypes.softwareLicense]),
  [auditLogActions.assetLicenseUpdated]: compatibility([auditLogEntityTypes.softwareLicense]),
  [auditLogActions.assetLicenseDeleted]: compatibility([auditLogEntityTypes.softwareLicense]),
  [auditLogActions.assetLicenseAssigned]: compatibility([auditLogEntityTypes.softwareLicense]),
  [auditLogActions.assetLicenseReleased]: compatibility([auditLogEntityTypes.softwareLicense]),
  [auditLogActions.assetLicenseKeyRevealed]: compatibility([auditLogEntityTypes.softwareLicense]),
  [auditLogActions.assetLicenseSaved]: compatibility([auditLogEntityTypes.softwareLicense]),
  [auditLogActions.assetContractCreated]: compatibility([auditLogEntityTypes.assetContract]),
  [auditLogActions.assetContractUpdated]: compatibility([auditLogEntityTypes.assetContract]),
  [auditLogActions.assetContractDeleted]: compatibility([auditLogEntityTypes.assetContract]),
  [auditLogActions.assetContractItemAdded]: compatibility([auditLogEntityTypes.assetContract]),
  [auditLogActions.assetContractItemRemoved]: compatibility([auditLogEntityTypes.assetContract]),
  [auditLogActions.assetContractSaved]: compatibility([auditLogEntityTypes.assetContract]),
  [auditLogActions.assetDirectorySyncDryRun]: compatibility([auditLogEntityTypes.asset]),
  [auditLogActions.assetDirectorySyncApplied]: compatibility([auditLogEntityTypes.asset]),
  [auditLogActions.assetTransferIssued]: compatibility([auditLogEntityTypes.assetTransfer]),
  [auditLogActions.assetTransferCancelled]: compatibility([auditLogEntityTypes.assetTransfer]),
  [auditLogActions.assetTransferSigned]: compatibility([auditLogEntityTypes.assetTransfer]),
  [auditLogActions.assetTransferTemplateUploaded]: compatibility([auditLogEntityTypes.assetTransfer]),
  [auditLogActions.assetSignatorySaved]: compatibility([auditLogEntityTypes.assetSignatory]),
  // W3.27: schema version 2 - the metadata now names the superseded version.
  // W3.30 (BA-config-versioning-03): a break-glass activation carries
  // `validationBypass`, so the compatibility pin moves with the metadata schema.
  [auditLogActions.configVersionActivated]: compatibility([auditLogEntityTypes.configVersion], 3),
  [auditLogActions.configVersionRolledBack]: compatibility([auditLogEntityTypes.configVersion], 2),
  // W3.91 (`BA-config-versioning-18`): schema 2 adds the coverage numbers to the
  // shadow verdict; a reader of version 1 rows still sees every field it knew.
  [auditLogActions.configVersionShadowed]: compatibility([auditLogEntityTypes.configVersion], 2),
  // W3.92 (BA-config-versioning-19): creation and validation describe a version row;
  // a content read or a refusal can name either the version or the package it was
  // about, which is why those two accept both entity types.
  [auditLogActions.configVersionCreated]: compatibility([auditLogEntityTypes.configVersion]),
  [auditLogActions.configVersionValidated]: compatibility([auditLogEntityTypes.configVersion]),
  [auditLogActions.configVersionContentRead]: compatibility([
    auditLogEntityTypes.configVersion,
    auditLogEntityTypes.configPackage,
  ]),
  [auditLogActions.configVersionAttemptRefused]: compatibility([
    auditLogEntityTypes.configVersion,
    auditLogEntityTypes.configPackage,
  ]),
  // W3.31 (BA-config-versioning-07): schema v2 — the export carries `stepUp`.
  // W3.65 (BA-config-versioning-13): schema v3 — it also names the package and the key.
  [auditLogActions.configVersionExported]: compatibility([auditLogEntityTypes.configVersion], 3),
  // W3.65: schema v2 — the import carries the package identity, the verifying key and,
  // for an unverifiable file, the identity proof of the person who accepted it.
  [auditLogActions.configVersionImported]: compatibility([auditLogEntityTypes.configVersion], 2),
  [auditLogActions.problemCreated]: compatibility([auditLogEntityTypes.problem]),
  [auditLogActions.problemUpdated]: compatibility([auditLogEntityTypes.problem]),
  [auditLogActions.problemClaimed]: compatibility([auditLogEntityTypes.problem]),
  [auditLogActions.problemStatusChanged]: compatibility([auditLogEntityTypes.problem]),
  [auditLogActions.problemClosed]: compatibility([auditLogEntityTypes.problem]),
  [auditLogActions.problemCancelled]: compatibility([auditLogEntityTypes.problem]),
  [auditLogActions.problemReopened]: compatibility([auditLogEntityTypes.problem]),
  [auditLogActions.problemKnowledgeArticleCreated]: compatibility([auditLogEntityTypes.problem]),
  [auditLogActions.problemHandoffRequested]: compatibility([auditLogEntityTypes.problem]),
  [auditLogActions.problemHandoffAccepted]: compatibility([auditLogEntityTypes.problem]),
  [auditLogActions.problemHandoffRejected]: compatibility([auditLogEntityTypes.problem]),
  [auditLogActions.problemHandoffCancelled]: compatibility([auditLogEntityTypes.problem]),
  [auditLogActions.problemTicketsResolved]: compatibility([auditLogEntityTypes.problem]),
  [auditLogActions.changeCreated]: compatibility([auditLogEntityTypes.change], 2),
  [auditLogActions.changeStatusChanged]: compatibility([auditLogEntityTypes.change]),
  [auditLogActions.changeApprovalRecorded]: compatibility([auditLogEntityTypes.change]),
  [auditLogActions.changeUpdated]: compatibility([auditLogEntityTypes.change]),
  [auditLogActions.changeClaimed]: compatibility([auditLogEntityTypes.change]),
  [auditLogActions.changeTemplateSaved]: compatibility([auditLogEntityTypes.changeTemplate], 2),
  [auditLogActions.knowledgeCategoryCreated]: compatibility([auditLogEntityTypes.knowledgeCategory]),
  // W7.83 (BA-knowledge-base-09): schema v2 — the update carries before/after.
  [auditLogActions.knowledgeCategoryUpdated]: compatibility([auditLogEntityTypes.knowledgeCategory], 2),
  [auditLogActions.knowledgeCategoryArchived]: compatibility([auditLogEntityTypes.knowledgeCategory]),
  [auditLogActions.knowledgeCategoryRestored]: compatibility([auditLogEntityTypes.knowledgeCategory]),
  [auditLogActions.knowledgeArticleDraftedFromReply]: compatibility([auditLogEntityTypes.knowledgeArticle]),
  [auditLogActions.knowledgeArticleReplyRedacted]: compatibility([auditLogEntityTypes.knowledgeArticle]),
  // W7.91 (BA-knowledge-base-18): resolving a comment is a fact about the feedback row, not about the
  // article, so the entity is the row itself and the action stays `producer` scoped (the article carries
  // the unit, the feedback row does not).
  [auditLogActions.knowledgeCommentResolved]: compatibility([auditLogEntityTypes.knowledgeFeedback]),
  // W7.88 (BA-knowledge-base-15): the delete tombstone is an entity-scoped-by-meaning
  // event on the article; the action stays `producer` scoped because the row (and its
  // `organizationalUnit` FK) is gone by the time the entry is read.
  [auditLogActions.knowledgeArticleDeleted]: compatibility([auditLogEntityTypes.knowledgeArticle]),
});

export type AuditExtensionDefinition = Readonly<{
  compatibility: AuditActionCompatibility;
  scopePolicy: 'global' | 'producer' | 'entity';
  metadataSchema: Readonly<{
    version: 1;
    allowedKeys: ReadonlySet<string>;
    sensitivity: 'operational' | 'pseudonymous' | 'restricted';
  }>;
}>;

/** Extensions are admitted only by a reviewed static declaration, never by namespace shape alone. */
export const auditExtensionDefinitionRegistry: Readonly<Record<string, AuditExtensionDefinition>> = Object.freeze({});
const extensionActionPattern = /^ext\.[a-z0-9][a-z0-9-]{1,31}\.[a-z][a-z0-9._-]{1,95}$/u;

export function getAuditExtensionDefinition(action: string): AuditExtensionDefinition | undefined {
  if (!extensionActionPattern.test(action)) return undefined;
  return auditExtensionDefinitionRegistry[action];
}

export function getAuditActionCompatibility(action: string): AuditActionCompatibility | undefined {
  if (Object.prototype.hasOwnProperty.call(auditActionCompatibilityRegistry, action)) return auditActionCompatibilityRegistry[action];
  return getAuditExtensionDefinition(action)?.compatibility;
}
