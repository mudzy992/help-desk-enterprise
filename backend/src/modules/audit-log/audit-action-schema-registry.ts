import { auditLogActions } from './audit-log.constants';

export type AuditMetadataSensitivity = 'operational' | 'pseudonymous' | 'restricted';
export type AuditActionSchema = Readonly<{ version: number; allowedKeys: ReadonlySet<string>; sensitivity: AuditMetadataSensitivity }>;

function schema(keys: readonly string[], sensitivity: AuditMetadataSensitivity = 'operational', version = 1): AuditActionSchema {
  return Object.freeze({ version, allowedKeys: new Set(keys), sensitivity });
}

/** Every registered action has an explicit, versioned top-level metadata allowlist. */
export const auditActionSchemaRegistry: Readonly<Record<string, AuditActionSchema>> = Object.freeze({
  [auditLogActions.policyPackApply]: schema(['createdRolePermissionCount', 'createdUserRoleCount', 'packKey', 'serviceId', 'servicePolicyAfter', 'servicePolicyBefore']),
  [auditLogActions.policyPackUnapply]: schema(['packKey', 'removedUserRoleCount', 'serviceId', 'unboundOrganizationalUnit', 'unboundService']),
  [auditLogActions.ticketConfidentialViewed]: schema(['result', 'via'], 'restricted'),
  [auditLogActions.ticketConfidentialDenied]: schema(['result', 'via'], 'restricted'),
  [auditLogActions.ticketConfidentialBreakGlass]: schema(['correlationId', 'result', 'via'], 'restricted'),
  [auditLogActions.ticketBulkExecute]: schema(['actionType', 'batchId', 'ticketIds', 'operationId', 'mode', 'outcome', 'succeeded', 'failed']),
  [auditLogActions.ticketForwarded]: schema(['batchId', 'forwardEventId', 'fromGroupId', 'fromUnitId', 'isCrossOu', 'reason', 'toGroupId', 'toUnitId', 'toUserId', 'viaBulk']),
  [auditLogActions.ticketMessageCreated]: schema(['idempotencyKey', 'messageId', 'messageType', 'source']),
  [auditLogActions.ticketPriorityOverridden]: schema(['from', 'reason', 'resetToMatrix', 'to']),
  [auditLogActions.ticketMerged]: schema(['batchId', 'childTicketIds', 'parentTicketId', 'parentTicketNumber', 'reason', 'role']),
  [auditLogActions.ticketUnmerged]: schema(['childTicketId', 'parentTicketId', 'reason', 'role']),
  [auditLogActions.ticketsExport]: schema([
    'eligibleCountIsLowerBound',
    'eligibleCountLowerBound',
    'filters',
    'format',
    'maxRows',
    'recordCount',
    'truncated',
  ], 'pseudonymous'),
  [auditLogActions.auditExport]: schema(['completed', 'format', 'recordCount'], 'pseudonymous'),
  [auditLogActions.reportsExport]: schema(['boundaries', 'fileName', 'format', 'from', 'organizationalUnitId', 'pack', 'recordCount', 'to', 'windowMode'], 'pseudonymous'),
  [auditLogActions.supportBundleExport]: schema(
    ['auditExport', 'auditSelection', 'parts', 'scope'],
    'pseudonymous',
    2,
  ),
  [auditLogActions.supportBundleExportRequested]: schema(
    ['auditSelection', 'expiresAt', 'reason', 'scope'],
    'restricted',
    2,
  ),
  [auditLogActions.supportBundleExportApproved]: schema(
    ['approvalExpiresAt', 'auditSelection', 'scope'],
    'restricted',
    2,
  ),
  // W9.21 (BA-obs-07): immutable lifecycle rows link to the same approved export id.
  [auditLogActions.supportBundleExportStarted]: schema(['scope'], 'pseudonymous'),
  [auditLogActions.supportBundleExportFailed]: schema(['reason', 'scope'], 'pseudonymous'),
  [auditLogActions.supportBundleExportInterrupted]: schema(['reason', 'scope'], 'pseudonymous'),
  [auditLogActions.supportBundleExportDownloadStarted]: schema(['scope'], 'pseudonymous'),
  [auditLogActions.supportBundleExportDownloaded]: schema(
    ['bytes', 'durationMs', 'scope'],
    'pseudonymous',
  ),
  [auditLogActions.supportBundleExportDownloadFailed]: schema(
    ['bytes', 'reason', 'scope'],
    'pseudonymous',
  ),
  [auditLogActions.supportBundleExportDownloadInterrupted]: schema(
    ['bytes', 'reason', 'scope'],
    'pseudonymous',
  ),
  [auditLogActions.notificationReceipt]: schema(['equals', 'eventId', 'kind', 'path']),
  [auditLogActions.ticketRemoteAcknowledged]: schema(['event']),
  // W2.35 (`BA-rbac-08`): the seeder records the operator's consent (`intent`) and
  // the reviewed plan (`planFingerprint`) next to the links it added.
  [auditLogActions.rolePermissionReplace]: schema(['addedPermissionKeys', 'intent', 'nextPermissionKeys', 'planFingerprint', 'previewedAt', 'previousPermissionKeys', 'reason', 'roleKey', 'via']),
  [auditLogActions.userRoleAssign]: schema(['organizationalUnitId', 'roleKey', 'serviceId', 'userId'], 'restricted'),
  [auditLogActions.userRoleRemove]: schema(['organizationalUnitId', 'roleKey', 'serviceId', 'userId'], 'restricted'),
  // W2.26 (`BA-users-02`): the account's creation entry records how the temporary
  // password left the system (`ui` in the response, `email` by durable delivery).
  [auditLogActions.userCreated]: schema(
    ['after', 'roleKey', 'temporaryPasswordDelivery', 'via'],
    'restricted',
  ),
  [auditLogActions.userUpdated]: schema(['after', 'before', 'directoryIdentityLinked', 'directoryKind', 'displayName', 'email'], 'restricted'),
  // W2.47 (`BA-users-09`): the deletion entry states the subject as a keyed fingerprint and the
  // retention contract; the direct identifiers it used to name are no longer accepted (v2).
  [auditLogActions.userDeleted]: schema(['before', 'retention', 'subject'], 'restricted', 2),
  [auditLogActions.userPasswordReset]: schema(['mustChangePassword', 'reason'], 'restricted'),
  [auditLogActions.userPasswordResetRejected]: schema(['isLocalOnly', 'reason'], 'restricted'),
  [auditLogActions.userDirectoryUnlinked]: schema(['after', 'before', 'directoryKind'], 'restricted'),
  [auditLogActions.organizationalUnitCreated]: schema(['after', 'source']),
  [auditLogActions.organizationalUnitUpdated]: schema(['affectedDescendantCount', 'after', 'before', 'source']),
  [auditLogActions.organizationalUnitDeleted]: schema(['affectedUserIds', 'before', 'blockers', 'removedRoleAssignments', 'source']),
  [auditLogActions.groupCreated]: schema(['after']),
  [auditLogActions.groupUpdated]: schema(['after', 'before', 'reason', 'replacementGroupId', 'replacementGroupKey']),
  // W2.37c: `dependencies` (W2.12) says what the delete detached or cascaded;
  // without it every group delete failed with AUDIT_METADATA_FIELD_NOT_ALLOWED.
  [auditLogActions.groupDeleted]: schema(['before', 'dependencies']),
  [auditLogActions.groupMemberAdded]: schema(['membership', 'userId']),
  [auditLogActions.groupMemberRemoved]: schema(['membership', 'userId']),
  [auditLogActions.emailTemplateTestSent]: schema(['locale', 'outcome']),
  [auditLogActions.userEntraBound]: schema([], 'restricted'),
  [auditLogActions.userEntraJitProvisioned]: schema([], 'restricted'),
  [auditLogActions.userEntraBindingRejected]: schema([], 'restricted'),
  [auditLogActions.authMfaEnrolled]: schema([], 'restricted'),
  [auditLogActions.authMfaDisabled]: schema([], 'restricted'),
  [auditLogActions.authMfaReset]: schema(['reason', 'via'], 'restricted'),
  [auditLogActions.authMfaRecoveryUsed]: schema(['remaining'], 'restricted', 2),
  [auditLogActions.authMfaRecoveryRegenerated]: schema([], 'restricted'),
  [auditLogActions.authMfaFailed]: schema([], 'restricted'),
  [auditLogActions.authMfaPasskeyEnrolled]: schema(['aaguid'], 'restricted', 2),
  [auditLogActions.authMfaPasskeyRemoved]: schema([], 'restricted'),
  [auditLogActions.authMfaPasskeyCloneDetected]: schema(
    [
      'aaguid',
      'deviceName',
      'ip',
      'passkeyFingerprint',
      'presentedCounter',
      'remainingPasskeys',
      'removed',
      'storedCounter',
    ],
    'restricted',
  ),
  [auditLogActions.authRateLimitsChanged]: schema(['accountDelayStartsAfterFailures', 'ipMaxFailures', 'ipWindowSeconds', 'otherMaxFailures'], 'restricted'),
  [auditLogActions.authSessionRevoked]: schema(['reason', 'sessionId'], 'restricted', 2),
  [auditLogActions.authSessionsRevokedAll]: schema(['count', 'keptCurrent', 'reason'], 'restricted', 2),
  [auditLogActions.authSecurityTransitionApplied]: schema(
    ['cutoffAt', 'mfaFactors', 'passkeys', 'recoveryFactors', 'sessions', 'transition'],
    'restricted',
  ),
  [auditLogActions.authorizationSuperAdminBypass]: schema(['decision', 'method', 'organizationalUnitId', 'permissionMatchMode', 'requiredPermissions', 'requiredRoles', 'resource', 'route', 'serviceId'], 'restricted'),
  [auditLogActions.notificationPreferencesReset]: schema([]),
  [auditLogActions.authPasswordChanged]: schema([], 'restricted'),
  [auditLogActions.authPasswordExpired]: schema([], 'restricted'),
  [auditLogActions.authLoginFailed]: schema(['accountKey', 'ipKey', 'provider', 'reason'], 'restricted'),
  [auditLogActions.authPasswordResetMustChange]: schema(['reason', 'status'], 'restricted'),
  // W2.50 (`BA-security-06`): a run reports the targets that left the eligible set before their
  // block (`skippedUsers`) instead of silently touching them.
  [auditLogActions.authAdminBulkPasswordReset]: schema(
    [
      'changedUsers',
      'eligibleUsers',
      'failedUsers',
      'pendingUsers',
      'revokedSessions',
      'skippedUsers',
      'status',
    ],
    'restricted',
    2,
  ),
  [auditLogActions.directoryTestConnection]: schema([]),
  [auditLogActions.directoryDryRun]: schema([]),
  [auditLogActions.directorySyncApplied]: schema([]),
  [auditLogActions.directorySyncAborted]: schema([]),
  [auditLogActions.directoryCatalogUnitCreated]: schema(['after', 'source']),
  [auditLogActions.directoryCatalogUnitUpdated]: schema([
    'affectedDescendantCount',
    'after',
    'before',
    'source',
  ]),
  [auditLogActions.directoryCatalogUnitDeleted]: schema([
    'affectedUserCount',
    'before',
    'removedRoleAssignments',
    'source',
  ]),
  [auditLogActions.reportTrendsExported]: schema(['fileName', 'format', 'from', 'granularity', 'groupId', 'priority', 'recordCount', 'serviceId', 'to'], 'pseudonymous'),
  // W7.108: a preview has no file, so the allowlist cannot admit export keys.
  [auditLogActions.reportPackPreviewed]: schema(['boundaries', 'from', 'organizationalUnitId', 'pack', 'recordCount', 'to', 'truncated', 'truncatedInput', 'windowMode'], 'pseudonymous'),
  [auditLogActions.reportPdfPrintIntent]: schema(['artifactStored', 'from', 'renderer', 'to', 'view'], 'pseudonymous'),
  // Historical rows only (pre-W7.107); nothing writes this action any more.
  [auditLogActions.reportPdfExported]: schema(['from', 'to', 'view'], 'pseudonymous'),
  [auditLogActions.reportScheduleCreated]: schema(['enabled', 'frequency', 'name', 'packKeys', 'recipientCount', 'sections', 'sendTime']),
  [auditLogActions.reportScheduleUpdated]: schema(['changed', 'enabled', 'recipientCount']),
  [auditLogActions.reportScheduleDeleted]: schema(['frequency', 'name', 'recipientCount']),
  [auditLogActions.reportScheduleSent]: schema(['errorCode', 'periodEnd', 'periodStart', 'recipientCount', 'runId', 'sentCount', 'skippedCount', 'status', 'trigger']),
  [auditLogActions.reportScheduleTestSent]: schema(['name']),
  [auditLogActions.privacyRequestCreated]: schema(['channel', 'dueAt', 'type'], 'restricted'),
  [auditLogActions.privacyRequestUpdated]: schema(['changed'], 'restricted'),
  [auditLogActions.privacyRequestExtended]: schema(['extendedDueAt'], 'restricted'),
  [auditLogActions.privacyRequestClosed]: schema(['onTime', 'outcome'], 'restricted'),
  [auditLogActions.privacyExportRequested]: schema(['includeAttachments', 'includeInternalNotes', 'internalNotesReason', 'requestId', 'subjectUserId'], 'restricted'),
  [auditLogActions.privacyExportDownloadAttempted]: schema(['download', 'subjectUserId'], 'restricted'),
  // W3.49 (`BA-privacy-06`): the delivered event names what actually reached the
  // client (bytes, milliseconds); the failed one names why it did not.
  [auditLogActions.privacyExportDownloaded]: schema(['bytes', 'download', 'durationMs', 'subjectUserId'], 'restricted'),
  [auditLogActions.privacyExportDownloadFailed]: schema(['bytes', 'download', 'reason', 'subjectUserId'], 'restricted'),
  [auditLogActions.privacyErasureRequested]: schema(['deleteOwnAttachments', 'identity', 'needsApproval', 'requestId', 'userId'], 'restricted'),
  [auditLogActions.privacyErasureApproved]: schema(['identity', 'userId'], 'restricted'),
  [auditLogActions.privacyErasureCancelled]: schema(['userId'], 'restricted'),
  [auditLogActions.privacySubjectAnonymized]: schema(['erasureId', 'pseudonymTag', 'report'], 'restricted'),
  [auditLogActions.privacyRetentionRun]: schema(['bytes', 'category', 'configDays', 'hashAlgorithm', 'index', 'items', 'marker', 'mode', 'phase', 'status'], 'restricted'),
  [auditLogActions.privacyLegalHoldSet]: schema(['reason', 'target'], 'restricted'),
  [auditLogActions.privacyLegalHoldCleared]: schema(['reason', 'target'], 'restricted'),
  // W3.15 (`BA-privacy-04`): the manifest moved out of metadata (it was capped at
  // 2000 ids) and into `AuditChainEpochEntry`, which is complete. The entry now
  // names that epoch and the two head maps it signed, instead of a partial list.
  [auditLogActions.auditRedacted]: schema(
    ['epochId', 'epochSequence', 'postHeadsDigest', 'preHeadsDigest', 'redacted', 'sealed'],
    'restricted',
    2,
  ),
  // W1.17: the CLI audit binds a versioned command, target and input-manifest
  // digest. Checkpoint metadata is aggregate-only (numeric cursor/counts); raw
  // input rows and values never enter the audit chain.
  [auditLogActions.cliCommandExecuted]: schema([
    'afterManifestDigest',
    'beforeManifestDigest',
    'checkpointCursor',
    'checkpointSequence',
    'command',
    'commandVersion',
    'confirmation',
    'counts',
    'environment',
    'inputManifestDigest',
    'mode',
    'operationId',
    'outcome',
    'reason',
    'targetFingerprint',
  ], 'operational', 2),
  [auditLogActions.securityMfaSecretsReencrypted]: schema(['alreadyCurrent', 'concurrentSkip', 'reason', 'reencrypted', 'unreadable', 'via']),
  // W3.94a: the inventory repair reports what the 2026-10-29 run needed and never
  // had — which key did it (`keyId`, a hash prefix, never key material), where that
  // key came from (`keySource`), and, per class, what was written and proven by
  // reading the row back (`reencrypted`, `verified`, `untouched`, `failed`). All of
  // them are counts or a closed vocabulary; no value is ever carried.
  [auditLogActions.securitySettingsSecretsReencrypted]: schema([
    'alreadyCurrent',
    'concurrentSkip',
    'failed',
    'keyId',
    'keySource',
    'reason',
    'reencrypted',
    'unreadable',
    'untouched',
    'verified',
    'via',
  ]),
  [auditLogActions.securityAuditWebhookKeyRotated]: schema(['keyId', 'previousKeyId', 'rotatedAt', 'graceKeyPresent']),
  [auditLogActions.auditRetentionPurged]: schema(['purged', 'purgedTotal', 'throughCreatedAt', 'throughHash', 'throughId']),
  [auditLogActions.opsAlertAcknowledged]: schema(['key', 'severity']),
  [auditLogActions.opsAlertsSilenced]: schema(['minutes', 'reason', 'until']),
  [auditLogActions.opsAlertsUnsilenced]: schema([]),
  [auditLogActions.opsAlertTestSent]: schema(['channels']),
  [auditLogActions.opsDlqBaselineAcknowledged]: schema(['failedByQueue', 'integrationDlq']),
  [auditLogActions.integrationJobRetried]: schema(['fromStatus', 'previousAdminRetries', 'previousAttempts', 'previousErrorCode', 'previousNextRetryAt', 'toStatus'], 'operational', 2),
  [auditLogActions.statusIncidentCreated]: schema(['impact', 'linkedTickets', 'notify', 'serviceIds', 'visibility', 'backdated', 'backdatedDays', 'backdatedReason']),
  [auditLogActions.statusIncidentEdited]: schema(['changed', 'impact', 'revokedSubscriptions', 'services', 'visibility', 'title', 'titleEn']),
  [auditLogActions.statusIncidentUpdatePosted]: schema(['from', 'to']),
  [auditLogActions.statusIncidentResolved]: schema(['durationMinutes', 'from', 'to']),
  [auditLogActions.statusIncidentTicketLinked]: schema(['ticketId']),
  [auditLogActions.statusIncidentTicketUnlinked]: schema(['ticketId']),
  [auditLogActions.onCallScheduleSaved]: schema(['autoAssignOutsideHours', 'created', 'groupId', 'handoffMinute', 'isActive', 'memberUserIds', 'ownerUserId', 'reason', 'rotationLength', 'rotationStartDate', 'timezone']),
  [auditLogActions.onCallScheduleDeleted]: schema(['groupId', 'reason']),
  [auditLogActions.onCallOverrideCreated]: schema(['endsAt', 'overrideId', 'reason', 'source', 'startsAt', 'swapRequestId', 'userId']),
  [auditLogActions.onCallOverrideDeleted]: schema(['endsAt', 'overrideId', 'reason', 'startsAt', 'userId']),
  [auditLogActions.onCallSwapRequested]: schema(['colleagueId', 'endsAt', 'startsAt', 'swapRequestId']),
  [auditLogActions.onCallSwapAccepted]: schema(['swapRequestId']),
  [auditLogActions.onCallSwapDeclined]: schema(['swapRequestId']),
  [auditLogActions.onCallSwapCancelled]: schema(['swapRequestId']),
  [auditLogActions.onCallCalendarTokenRotated]: schema([]),
  [auditLogActions.onCallCalendarTokenRevoked]: schema([]),
  [auditLogActions.onCallEscalationNotified]: schema(['groupId', 'ruleId', 'userId']),
  [auditLogActions.slaEscalationAudienceEmpty]: schema(['organizationalUnitId', 'reason', 'ruleId', 'serviceId']),
  [auditLogActions.announcementCreated]: schema(['severity', 'title']),
  [auditLogActions.announcementUpdated]: schema(['status', 'version']),
  [auditLogActions.announcementPublished]: schema(['audienceSize', 'endsAt', 'startsAt']),
  [auditLogActions.announcementWithdrawn]: schema(['reason']),
  [auditLogActions.announcementDeleted]: schema(['title']),
  [auditLogActions.announcementReminded]: schema(['emailQueued', 'notified']),
  [auditLogActions.announcementReportExported]: schema(['rows'], 'pseudonymous'),
  [auditLogActions.assetTypeSaved]: schema(['archived', 'attribute', 'created', 'key', 'routingGroupId']),
  [auditLogActions.assetLocationSaved]: schema(['archived', 'created'], 'operational', 2),
  [auditLogActions.assetRetired]: schema(['assetTag', 'reason', 'releasedLicenses']),
  [auditLogActions.assetDisposed]: schema(['assetTag', 'reason', 'releasedLicenses']),
  [auditLogActions.assetDeleted]: schema(['assetTag']),
  [auditLogActions.assetImportApplied]: schema(['created', 'failed', 'fileName', 'mode', 'status', 'updated']),
  [auditLogActions.assetExported]: schema(['fileName', 'format'], 'pseudonymous'),
  [auditLogActions.assetTicketLinked]: schema(['ticketId', 'ticketNumber']),
  [auditLogActions.assetTicketUnlinked]: schema(['ticketId', 'ticketNumber']),
  [auditLogActions.assetLicenseCreated]: schema(['hasKey', 'kind']),
  [auditLogActions.assetLicenseUpdated]: schema(['keyChanged']),
  [auditLogActions.assetLicenseDeleted]: schema(['assignments', 'productName']),
  [auditLogActions.assetLicenseAssigned]: schema(['assetId', 'target', 'userId']),
  [auditLogActions.assetLicenseReleased]: schema(['assignmentId']),
  [auditLogActions.assetLicenseKeyRevealed]: schema([], 'restricted'),
  [auditLogActions.assetLicenseSaved]: schema(['kdf', 'via']),
  [auditLogActions.assetContractCreated]: schema(['kind']),
  [auditLogActions.assetContractUpdated]: schema([]),
  [auditLogActions.assetContractDeleted]: schema(['items', 'supplier']),
  [auditLogActions.assetContractItemAdded]: schema(['assetId']),
  [auditLogActions.assetContractItemRemoved]: schema(['assetId']),
  [auditLogActions.assetContractSaved]: schema([]),
  [auditLogActions.assetDirectorySyncDryRun]: schema(['applied', 'conflicts', 'durationMs', 'missingGuardTripped', 'totals', 'trigger', 'wouldFlagMissing']),
  [auditLogActions.assetDirectorySyncApplied]: schema(['applied', 'conflicts', 'durationMs', 'missingGuardTripped', 'totals', 'trigger', 'wouldFlagMissing']),
  [auditLogActions.assetTransferIssued]: schema(['assetCount', 'fromUserId', 'number', 'scenario', 'toUserId']),
  [auditLogActions.assetTransferCancelled]: schema(['number', 'reason']),
  [auditLogActions.assetTransferSigned]: schema(['fileName', 'number', 'replaced', 'sizeBytes']),
  [auditLogActions.assetTransferTemplateUploaded]: schema(['sha256', 'unknownTags', 'version']),
  [auditLogActions.assetSignatorySaved]: schema(['removed', 'title', 'userId']),
  // W3.27 (`BA-config-versioning-04`): activation and rollback now name the version
  // they superseded. Version 2: `previouslyActiveVersion` is a version number, the
  // same kind of operational reference `problemUpdated` already carries.
  // W3.30: `validationBypass` records a break-glass activation (count + issue codes
  // only, never the messages) so the decision is reviewable after the fact.
  // W3.69 (`BA-config-versioning-17`): `configurationRevision` names the committed
  // configuration generation the apply produced, so the entry an operator reads and the
  // invalidation the replicas received carry the same number. A counter, nothing else -
  // the key is additive, so the schema version stays where it was.
  [auditLogActions.configVersionActivated]: schema(
    ['configurationRevision', 'previouslyActiveVersion', 'reason', 'rollbackOfVersion', 'validationBypass', 'version'],
    'operational',
    3,
  ),
  [auditLogActions.configVersionRolledBack]: schema(
    ['configurationRevision', 'previouslyActiveVersion', 'reason', 'rollbackOfVersion', 'version'],
    'operational',
    2,
  ),
  // W3.64 (BA-config-versioning-12): the shadow entry carries the verdict and the
  // threshold it was judged by - counts and ratios only, never ticket ids or content.
  // W3.91 (BA-config-versioning-18): the coverage numbers join it (schema version 2),
  // so "the sample reached 12 of 14 combinations" is auditable, not just on screen.
  [auditLogActions.configVersionShadowed]: schema(
    [
      'accepted',
      'coveredStrata',
      'coverageRatio',
      'maxMismatchRatio',
      'mismatchRatio',
      'policyVersion',
      'routingGroupMismatches',
      'sampleSize',
      'slaRuleMismatches',
      'strata',
      'version',
    ],
    'operational',
    2,
  ),
  // W3.92 (BA-config-versioning-19): the four actions that were missing from the
  // control plane's history. Every field is an id, a count, a code or a boolean -
  // no snapshot, no setting value, no template body, no package content.
  [auditLogActions.configVersionCreated]: schema(
    ['hasReleaseNotes', 'rollbackOfVersion', 'status', 'version'],
    'operational',
    1,
  ),
  // The validation result: whether it passed, how many issues, and which codes -
  // capped, because the point is "what kind of problem", not a transcript.
  [auditLogActions.configVersionValidated]: schema(
    ['codes', 'issueCount', 'status', 'valid', 'version'],
    'operational',
    1,
  ),
  // A content read says *which* read happened over *which* object, never the content.
  [auditLogActions.configVersionContentRead]: schema(
    ['againstVersion', 'blockers', 'canImport', 'operation', 'packageId', 'signature', 'version'],
    'operational',
    1,
  ),
  // A refusal names the operation and the reason code the caller was given.
  [auditLogActions.configVersionAttemptRefused]: schema(
    ['operation', 'packageId', 'reason', 'version'],
    'operational',
    1,
  ),
  // W3.31 (BA-config-versioning-07): the export names the identity proof that
  // allowed it, so "who took a copy, and how did they prove it was them" is one row.
  // W3.65 (BA-config-versioning-13): the export names the package it produced and the
  // key that vouched for it, so "which file left" and "with which key" are one row.
  [auditLogActions.configVersionExported]: schema(
    ['checksum', 'includesEnvironmentBound', 'packageId', 'signatureKeyId', 'signed', 'stepUp', 'version'],
    'operational',
    3,
  ),
  // W3.65: the import records the package identity (the anti-replay key), the key that
  // verified it, and - when the file could not be verified - the identity proof of the
  // person who accepted it.
  [auditLogActions.configVersionImported]: schema(
    [
      'appVersion',
      'applyEnvironmentBound',
      'checksum',
      'created',
      'exportedAt',
      'mappings',
      'packageId',
      'signature',
      'signatureKeyId',
      'skipped',
      'sourceEnvironment',
      'sourceVersion',
      'stepUp',
    ],
    'operational',
    2,
  ),
  [auditLogActions.problemCreated]: schema(['organizationalUnitId', 'priority', 'sequence']),
  // W7.30: which fields changed (names only), and from/to for the references
  // and classifications an investigation needs. Free text never carries values.
  [auditLogActions.problemUpdated]: schema([
    'changedFields',
    'impact',
    'organizationalUnitId',
    'ownerUserId',
    'previousImpact',
    'previousOrganizationalUnitId',
    'previousOwnerUserId',
    'previousPriority',
    'previousRootCauseCategory',
    'previousServiceId',
    'previousUrgency',
    'priority',
    'rootCauseCategory',
    'serviceId',
    'textChanged',
    'urgency',
  ], 'pseudonymous'),
  [auditLogActions.problemClaimed]: schema(['ownerUserId', 'previousOwnerUserId'], 'pseudonymous'),
  [auditLogActions.problemStatusChanged]: schema(['from', 'reason', 'to']),
  [auditLogActions.problemClosed]: schema(['auto', 'days', 'from', 'reason', 'to']),
  [auditLogActions.problemCancelled]: schema(['from', 'reason', 'to']),
  [auditLogActions.problemReopened]: schema(['from', 'reason', 'to']),
  [auditLogActions.problemKnowledgeArticleCreated]: schema(['articleId']),
  [auditLogActions.problemHandoffRequested]: schema(['fromGroupId', 'handoffId', 'reason', 'toGroupId']),
  [auditLogActions.problemHandoffAccepted]: schema(['autoAccepted', 'fromGroupId', 'handoffId', 'toGroupId']),
  [auditLogActions.problemHandoffRejected]: schema(['fromGroupId', 'handoffId', 'toGroupId']),
  [auditLogActions.problemHandoffCancelled]: schema(['fromGroupId', 'handoffId', 'toGroupId']),
  [auditLogActions.problemTicketsResolved]: schema(['failed', 'resolved', 'skipped']),
  // BA-changes-16: creation records which approval body the change was routed
  // to and why, so a multi-CAB installation can prove the routing afterwards.
  [auditLogActions.changeCreated]: schema(
    ['cabGroupId', 'cabRouting', 'organizationalUnitId', 'risk', 'sequence', 'type'],
    'operational',
    2,
  ),
  // W7.68 (BA-changes-12): a transition that accepted a conflict preview keeps
  // the digest of the snapshot the approver saw, so the acknowledgement is
  // provable afterwards; the conflicts themselves stay in the change history.
  [auditLogActions.changeStatusChanged]: schema([
    'action',
    'conflictsAcknowledged',
    'from',
    'reason',
    'to',
  ]),
  [auditLogActions.changeApprovalRecorded]: schema(['decision', 'result', 'round']),
  // W7.67 (BA-changes-11): the edit names every changed field; references and
  // classifications carry before/after; free text is only named, never copied.
  [auditLogActions.changeUpdated]: schema(
    [
      'assetsAdded',
      'assetsRemoved',
      'cabGroupId',
      'changedFields',
      'impact',
      'likelihood',
      'organizationalUnitId',
      'ownerUserId',
      'plannedEnd',
      'plannedStart',
      'previousCabGroupId',
      'previousImpact',
      'previousLikelihood',
      'previousOrganizationalUnitId',
      'previousOwnerUserId',
      'previousPlannedEnd',
      'previousPlannedStart',
      'previousProblemId',
      'previousRisk',
      'problemId',
      'reauthorized',
      'risk',
      'servicesAdded',
      'servicesRemoved',
      'textChanged',
    ],
    'pseudonymous',
  ),
  [auditLogActions.changeClaimed]: schema(['ownerUserId', 'previousOwnerUserId'], 'pseudonymous'),
  // W7.71 (BA-changes-15): an edit names both revisions and every changed
  // field; scalars carry before/after, the four plans are only named, and the
  // service links are counted - the same rule the change edit follows.
  [auditLogActions.changeTemplateSaved]: schema(
    [
      'causesDowntime',
      'changedFields',
      'impact',
      'isActive',
      'likelihood',
      'name',
      'operation',
      'previousCausesDowntime',
      'previousImpact',
      'previousIsActive',
      'previousLikelihood',
      'previousName',
      'previousRevision',
      'revision',
      'servicesAdded',
      'servicesRemoved',
      'textChanged',
    ],
    'operational',
    2,
  ),
  [auditLogActions.knowledgeCategoryCreated]: schema(['key', 'nameBs', 'parentId']),
  // W7.83 (BA-knowledge-base-09): the update carries what changed. It was `schema([])` while the service sent
  // `before`/`after`, so every rename rolled back with AUDIT_METADATA_FIELD_NOT_ALLOWED after the row was written.
  [auditLogActions.knowledgeCategoryUpdated]: schema(['after', 'before'], 'operational', 2),
  [auditLogActions.knowledgeCategoryArchived]: schema(['key']),
  [auditLogActions.knowledgeCategoryRestored]: schema(['key']),
  [auditLogActions.knowledgeArticleDraftedFromReply]: schema(['messageId', 'ticketNumber']),
  [auditLogActions.knowledgeArticleReplyRedacted]: schema(['body', 'messageId', 'title']),
  // W7.88 (BA-knowledge-base-15): the delete tombstone. The allowlist deliberately
  // has no `title`/`body` - the content must not outlive the row it described.
  // W7.91 (BA-knowledge-base-18): the resolution names the article (context) and the moment the row was
  // written; the actor is the audit row's own `actorUserId`, and the comment text is deliberately absent —
  // it may hold personal data (see audit §8).
  [auditLogActions.knowledgeCommentResolved]: schema(['articleId', 'resolvedAt']),
  [auditLogActions.knowledgeArticleDeleted]: schema([
    'classification',
    'deletedAt',
    'feedbackCount',
    'organizationalUnitId',
    'ownerUserId',
    'ratingCount',
    'ratingSum',
    'reason',
    'reviewerUserId',
    'serviceId',
    'slug',
    'status',
    'viewCount',
    'viewDays',
  ]),
});

export function getAuditActionSchema(action: string): AuditActionSchema | undefined {
  return auditActionSchemaRegistry[action];
}
