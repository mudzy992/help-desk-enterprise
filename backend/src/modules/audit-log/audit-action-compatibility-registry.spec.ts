import { auditActionCompatibilityRegistry, getAuditActionCompatibility } from './audit-action-compatibility-registry';
import { auditLogActions, auditLogEntityTypes } from './audit-log.constants';
import { prepareAuditEntry } from './audit-event-policy';

/** Versioned contracts bumped after the registry was closed; see the schema spec. */
const bumpedSchemaVersions = new Map<string, number>([
  [auditLogActions.assetLocationSaved, 2],
  [auditLogActions.integrationJobRetried, 2],
  [auditLogActions.changeTemplateSaved, 2],
  // BA-changes-16: change creation records the CAB routing and its origin.
  [auditLogActions.changeCreated, 2],
  // W7.83 (BA-knowledge-base-09): schema v2 — the category update carries before/after.
  [auditLogActions.knowledgeCategoryUpdated, 2],
  // W2.47 (BA-users-09): schema v2 — subject fingerprint and retention instead of identifiers.
  [auditLogActions.userDeleted, 2],
  // W9.20 (BA-obs-06): selection and integrity-bound metadata are schema v2.
  [auditLogActions.supportBundleExport, 2],
  [auditLogActions.supportBundleExportRequested, 2],
  [auditLogActions.supportBundleExportApproved, 2],
  // W2.50 (BA-security-06): the bulk reset reports `skippedUsers` (targets that left the eligible
  // set between the listing and their block).
  [auditLogActions.authAdminBulkPasswordReset, 2],
  // Privileged-auth entries now have the bounded producer metadata contract.
  [auditLogActions.authMfaRecoveryUsed, 2],
  [auditLogActions.authMfaPasskeyEnrolled, 2],
  [auditLogActions.authSessionRevoked, 2],
  [auditLogActions.authSessionsRevokedAll, 2],
  // W3.15 (BA-privacy-04): schema v2 — the redaction entry names its chain epoch.
  [auditLogActions.auditRedacted, 2],
  // W1.17: command-version, manifest-digest and checkpoint metadata contract.
  [auditLogActions.cliCommandExecuted, 2],
  // W3.27 (BA-config-versioning-04): the metadata names the superseded version.
  [auditLogActions.configVersionActivated, 2],
  [auditLogActions.configVersionRolledBack, 2],
  // W3.30 (BA-config-versioning-03): schema v3 - a break-glass activation carries
  // `validationBypass` (issue count + codes) so the decision stays reviewable.
  [auditLogActions.configVersionActivated, 3],
  // W3.31 (BA-config-versioning-07): schema v2 - the export carries `stepUp`.
  [auditLogActions.configVersionExported, 2],
  // W3.65 (BA-config-versioning-13): schema v3 - the export also names the package and
  // the key that vouched for it; the import becomes v2 for the same reason.
  [auditLogActions.configVersionExported, 3],
  [auditLogActions.configVersionImported, 2],
  // W3.91 (BA-config-versioning-18): schema v2 - the shadow verdict carries coverage
  // (covered strata and their share of the window), counts only.
  [auditLogActions.configVersionShadowed, 2],
]);

describe('closed audit action/entity/schema compatibility registry', () => {
  it('covers every core action with its explicit schema version and registered entity types', () => {
    expect(Object.keys(auditActionCompatibilityRegistry).sort()).toEqual(Object.values(auditLogActions).sort());
    const knownEntities = new Set<string>(Object.values(auditLogEntityTypes));
    for (const [action, contract] of Object.entries(auditActionCompatibilityRegistry)) {
      expect(contract.schemaVersion).toBe(bumpedSchemaVersions.get(action) ?? 1);
      expect(contract.extension).toBe(false);
      expect(contract.entityTypes.size).toBeGreaterThan(0);
      for (const entityType of contract.entityTypes) expect(knownEntities.has(entityType)).toBe(true);
    }
  });

  it('rejects a known action paired with an unregistered entity type', () => {
    expect(() => prepareAuditEntry({
      action: auditLogActions.auditExport,
      entityType: auditLogEntityTypes.user,
      entityId: 'user-1', metadata: {}, actorUserId: null,
    })).toThrow('AUDIT_ACTION_ENTITY_SCHEMA_NOT_REGISTERED:audit.export:user:1');
  });

  it('accepts only the registered integration-job retry audit contract', () => {
    expect(() => prepareAuditEntry({
      action: auditLogActions.integrationJobRetried,
      entityType: auditLogEntityTypes.integrationJob,
      entityId: 'job-1',
      metadata: {
        fromStatus: 'DLQ',
        previousAttempts: 5,
        previousErrorCode: 'INTEGRATION_JOB_FAILED',
        previousNextRetryAt: null,
        previousAdminRetries: 2,
        toStatus: 'PENDING',
      },
      actorUserId: 'admin-1',
    })).not.toThrow();
    expect(() => prepareAuditEntry({
      action: auditLogActions.integrationJobRetried,
      entityType: auditLogEntityTypes.integrationJob,
      entityId: 'job-1',
      metadata: { rawError: 'should not be admitted' },
      actorUserId: 'admin-1',
    })).toThrow('AUDIT_METADATA_FIELD_NOT_ALLOWED:integration.job.retried:rawError');
  });

  it('does not admit a syntactically valid extension unless statically declared', () => {
    expect(getAuditActionCompatibility('ext.acme.case_opened')).toBeUndefined();
    expect(() => prepareAuditEntry({
      action: 'ext.acme.case_opened', entityType: auditLogEntityTypes.ticket,
      entityId: 'ticket-1', metadata: {}, actorUserId: null,
    })).toThrow('AUDIT_ACTION_NOT_REGISTERED');
  });
});
