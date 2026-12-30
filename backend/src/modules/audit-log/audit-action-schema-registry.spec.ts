import { auditActionSchemaRegistry } from './audit-action-schema-registry';
import { auditLogActions, auditLogEntityTypes } from './audit-log.constants';
import type { JsonValue } from '../change-log/change-log.types';
import { auditRedactedValue, prepareAuditEntry } from './audit-event-policy';

/**
 * Actions whose metadata allowlist changed after the closed registry was
 * introduced. Every bump is listed here on purpose, so a silent edit to a
 * versioned contract fails this spec.
 */
const bumpedSchemaVersions = new Map<string, number>([
  [auditLogActions.assetLocationSaved, 2],
  [auditLogActions.integrationJobRetried, 2],
  // W7.71 (BA-changes-15): the template save now carries revisions and a diff.
  [auditLogActions.changeTemplateSaved, 2],
  // BA-changes-16: change creation records the CAB routing and its origin.
  [auditLogActions.changeCreated, 2],
  // W7.83 (BA-knowledge-base-09): a category update may carry its before/after snapshot.
  [auditLogActions.knowledgeCategoryUpdated, 2],
  // W2.47 (BA-users-09): the deletion entry names the subject as a fingerprint plus the
  // retention contract; the shape that carried `before.displayName`/`before.email` is gone.
  [auditLogActions.userDeleted, 2],
  // W9.20 (BA-obs-06): export, request and approval events bind the exact audit window and integrity summary.
  [auditLogActions.supportBundleExport, 2],
  [auditLogActions.supportBundleExportRequested, 2],
  [auditLogActions.supportBundleExportApproved, 2],
  // W2.50 (BA-security-06): the bulk reset reports `skippedUsers` (targets that left the eligible
  // set between the listing and their block).
  [auditLogActions.authAdminBulkPasswordReset, 2],
  // Privileged-auth audit entries now accept the bounded metadata their producers emit.
  [auditLogActions.authMfaRecoveryUsed, 2],
  [auditLogActions.authMfaPasskeyEnrolled, 2],
  [auditLogActions.authSessionRevoked, 2],
  [auditLogActions.authSessionsRevokedAll, 2],
  // W3.15 (BA-privacy-04): the redaction entry names its chain epoch instead of a
  // truncated id list; completeness lives in `AuditChainEpochEntry`.
  [auditLogActions.auditRedacted, 2],
  // W1.17: CLI events now pin command version, input/output digests and checkpoints.
  [auditLogActions.cliCommandExecuted, 2],
  // W3.27 (BA-config-versioning-04): activation and rollback name the version they
  // superseded, so an investigation can follow the chain without the change log.
  [auditLogActions.configVersionActivated, 2],
  [auditLogActions.configVersionRolledBack, 2],
  // W3.30 (BA-config-versioning-03): a break-glass activation records what it chose
  // to ignore (`validationBypass`: issue count and codes, never the messages).
  [auditLogActions.configVersionActivated, 3],
  // W3.31 (BA-config-versioning-07): the export names the identity proof behind it.
  [auditLogActions.configVersionExported, 3],
  // W3.65 (BA-config-versioning-13): the import carries the package identity, the key
  // that verified it, and - for an unverifiable file - the proof of who accepted it.
  [auditLogActions.configVersionImported, 2],
  // W3.91 (BA-config-versioning-18): schema v2 - the shadow verdict carries coverage
  // (covered strata and their share of the window), counts only.
  [auditLogActions.configVersionShadowed, 2],
]);

describe('audit action schema registry', () => {
  it('has exactly one explicit versioned schema for every registered action', () => {
    const actions = Object.values(auditLogActions).sort();
    expect(Object.keys(auditActionSchemaRegistry).sort()).toEqual(actions);
    for (const action of actions) {
      const schema = auditActionSchemaRegistry[action];
      expect(schema?.version).toBe(bumpedSchemaVersions.get(action) ?? 1);
      expect(schema?.allowedKeys).toBeInstanceOf(Set);
      expect(['operational', 'pseudonymous', 'restricted']).toContain(schema?.sensitivity);
    }
  });

  it('accepts the metadata an activation and a rollback actually send (BA-config-versioning-04)', () => {
    // W3.27: `persistActivatedConfigVersion` started sending
    // `previouslyActiveVersion`. Without this allowlist every activation wrote the
    // snapshot and the version row, and then the whole transaction rolled back with
    // `AUDIT_METADATA_FIELD_NOT_ALLOWED:config_version.activate:previouslyActiveVersion`
    // — a 500 on the endpoint, with unit tests none the wiser. Both sides of the
    // pair are pinned: activation and rollback share the same metadata builder.
    for (const action of [auditLogActions.configVersionActivated, auditLogActions.configVersionRolledBack]) {
      expect(() =>
        prepareAuditEntry({
          action,
          entityType: auditLogEntityTypes.configVersion,
          entityId: 'version-7',
          actorUserId: 'user-1',
          metadata: { reason: 'E2E activate', rollbackOfVersion: null, version: 7, previouslyActiveVersion: 6 },
        }),
      ).not.toThrow();
    }
  });

  it('accepts the break-glass evidence a waived activation sends (BA-config-versioning-03)', () => {
    // W3.30: the only way past a real validation issue is an explicit acknowledgment
    // from a SUPER_ADMIN on an installation that set `blockActivationOnError = false`.
    // The evidence has to survive the allowlist, otherwise the bypass would be
    // invisible in the audit trail - which is the point of recording it.
    expect(() =>
      prepareAuditEntry({
        action: auditLogActions.configVersionActivated,
        entityType: auditLogEntityTypes.configVersion,
        entityId: 'version-7',
        actorUserId: 'user-1',
        metadata: {
          reason: 'E2E break glass',
          rollbackOfVersion: null,
          version: 7,
          previouslyActiveVersion: null,
          validationBypass: { issueCount: 2, codes: ['ROUTING_UNCOVERED', 'SLA_TARGET_INVALID'] },
        },
      }),
    ).not.toThrow();
  });

  it('accepts the snapshot a category update sends (BA-knowledge-base-09)', () => {
    // W7.83: the allowlist was empty while `KnowledgePortalService.updateCategory` sent `before`/`after`, so every
    // rename wrote the row and then failed with AUDIT_METADATA_FIELD_NOT_ALLOWED. This pins both fields.
    expect(() =>
      prepareAuditEntry({
        action: auditLogActions.knowledgeCategoryUpdated,
        entityType: auditLogEntityTypes.knowledgeCategory,
        entityId: 'category-1',
        actorUserId: 'user-1',
        metadata: { before: { nameBs: 'Mreža' }, after: { nameBs: 'Mreža i VPN' } },
      }),
    ).not.toThrow();
  });

  it('accepts the metadata the template editor actually sends (BA-changes-15)', () => {
    // W7.71: if this allowlist drifts, every template save rolls back with
    // AUDIT_METADATA_FIELD_NOT_ALLOWED - the same failure mode the on-call
    // override hit before its regression test existed.
    expect(() =>
      prepareAuditEntry({
        action: auditLogActions.changeTemplateSaved,
        entityType: auditLogEntityTypes.changeTemplate,
        entityId: 'template-1',
        actorUserId: 'user-1',
        metadata: {
          operation: 'updated',
          changedFields: ['name', 'impact', 'implementationPlan', 'services'],
          textChanged: ['implementationPlan'],
          name: 'Restart uz najavu',
          previousName: 'Restart',
          impact: 'MEDIUM',
          previousImpact: 'LOW',
          servicesAdded: 2,
          servicesRemoved: 1,
          previousRevision: '2027-01-01T10:00:00.000Z',
          revision: '2027-01-01T10:05:00.000Z',
        },
      }),
    ).not.toThrow();
  });

  it('accepts bounded metadata emitted by privileged authentication audit producers', () => {
    const prepare = (action: string, metadata: { readonly [key: string]: JsonValue }) =>
      prepareAuditEntry({
        action,
        entityType: auditLogEntityTypes.user,
        entityId: 'user-1',
        actorUserId: 'actor-1',
        metadata,
      });

    expect(() =>
      prepare(auditLogActions.authSessionsRevokedAll, {
        reason: 'admin',
        count: 3,
        keptCurrent: true,
      }),
    ).not.toThrow();
    expect(() =>
      prepare(auditLogActions.authMfaRecoveryUsed, { remaining: 2 }),
    ).not.toThrow();
    const revoked = prepare(auditLogActions.authSessionRevoked, {
      sessionId: 'session-123',
      reason: 'password_change',
    });
    expect(revoked.metadata).toEqual({ sessionId: auditRedactedValue, reason: 'password_change' });
    expect(() =>
      prepare(auditLogActions.authMfaPasskeyEnrolled, { aaguid: 'adce0002-35bc-c60a-648b-0b25f1f05503' }),
    ).not.toThrow();
  });

  it('accepts the immutable W9.20 support-bundle audit selection and integrity summary', () => {
    const auditSelection = {
      fromDate: '2026-10-01',
      throughDate: '2026-10-29',
      organizationalUnitId: 'ou_test-1',
    };
    const actions = [
      auditLogActions.supportBundleExportRequested,
      auditLogActions.supportBundleExportApproved,
    ];
    for (const action of actions) {
      expect(() =>
        prepareAuditEntry({
          action,
          entityType: auditLogEntityTypes.supportBundle,
          entityId: 'request-1',
          actorUserId: 'actor-1',
          metadata: { auditSelection, scope: ['audit'] },
        }),
      ).not.toThrow();
    }
    expect(() =>
      prepareAuditEntry({
        action: auditLogActions.supportBundleExport,
        entityType: auditLogEntityTypes.supportBundle,
        entityId: 'request-1',
        actorUserId: 'actor-1',
        metadata: {
          auditSelection,
          parts: ['manifest.json', 'audit-export.json'],
          scope: ['audit'],
          auditExport: {
            recordCount: 12,
            serializedBytes: 4096,
            sha256: 'a'.repeat(64),
            integrity: {
              status: 'verified',
              verification: 'selected-record-hashes',
              chainContinuity: 'not-verified-for-filtered-snapshot',
              checkedRecordCount: 12,
              sealedRecordCount: 0,
            },
          },
        },
      }),
    ).not.toThrow();
  });

  it('accepts only the bounded W9.21 support-bundle lifecycle metadata', () => {
    const scope = ['audit', 'configuration'];
    const rows = [
      [auditLogActions.supportBundleExportStarted, { scope }],
      [
        auditLogActions.supportBundleExportFailed,
        { reason: 'generation_failed', scope },
      ],
      [
        auditLogActions.supportBundleExportInterrupted,
        { reason: 'client_aborted', scope },
      ],
      [auditLogActions.supportBundleExportDownloadStarted, { scope }],
      [
        auditLogActions.supportBundleExportDownloaded,
        { bytes: 4096, durationMs: 80, scope },
      ],
      [
        auditLogActions.supportBundleExportDownloadFailed,
        { bytes: 12, reason: 'download_stream_failed', scope },
      ],
      [
        auditLogActions.supportBundleExportDownloadInterrupted,
        { bytes: 12, reason: 'client_aborted', scope },
      ],
    ] as const;

    for (const [action, metadata] of rows) {
      expect(() =>
        prepareAuditEntry({
          action,
          entityType: auditLogEntityTypes.supportBundle,
          entityId: 'export-request-21',
          actorUserId: 'actor-21',
          metadata,
        }),
      ).not.toThrow();
    }
    expect(() =>
      prepareAuditEntry({
        action: auditLogActions.supportBundleExportDownloadFailed,
        entityType: auditLogEntityTypes.supportBundle,
        entityId: 'export-request-21',
        actorUserId: 'actor-21',
        metadata: { bytes: 12, reason: 'download_stream_failed', scope, rawError: 'secret' },
      }),
    ).toThrow('AUDIT_METADATA_FIELD_NOT_ALLOWED:support_bundle.export_download_failed:rawError');
  });

  it('accepts the metadata the on-call override writer actually sends', () => {
    // Regression: insertOverride audits overrideId/swapRequestId, but the
    // allowlist omitted both, so every override creation (manual or swap
    // accept) rolled back with AUDIT_METADATA_FIELD_NOT_ALLOWED.
    expect(() =>
      prepareAuditEntry({
        action: auditLogActions.onCallOverrideCreated,
        entityType: auditLogEntityTypes.onCallSchedule,
        entityId: 'schedule-1',
        actorUserId: 'user-1',
        metadata: {
          overrideId: 'override-1',
          userId: 'user-2',
          startsAt: '2027-01-01T08:00:00.000Z',
          endsAt: '2027-01-01T16:00:00.000Z',
          reason: 'coverage',
          swapRequestId: 'swap-1',
        },
      }),
    ).not.toThrow();
  });

  it('admits the creation entry the account commit writes (BA-users-02)', () => {
    // W2.26: `createUser` records how the temporary password left the system, so the
    // allowlist has to carry the field — otherwise every account creation would roll
    // back on `AUDIT_METADATA_FIELD_NOT_ALLOWED`.
    expect(() =>
      prepareAuditEntry({
        action: auditLogActions.userCreated,
        entityType: auditLogEntityTypes.user,
        entityId: 'user-1',
        actorUserId: 'admin-1',
        metadata: {
          after: { displayName: 'Novi Korisnik', isLocalOnly: true },
          roleKey: 'USER',
          temporaryPasswordDelivery: 'email',
        },
      }),
    ).not.toThrow();
  });
});
