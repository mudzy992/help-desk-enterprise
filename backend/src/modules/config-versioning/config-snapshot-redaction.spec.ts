import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import { computeConfigSnapshotIntegrity, readConfigSnapshotIntegrityState } from './config-snapshot-integrity';
import {
  assertConfigSnapshotRetained,
  isConfigSnapshotRedacted,
  redactConfigImportMeta,
  redactConfigShadowResult,
  redactConfigSnapshot,
} from './config-snapshot-redaction';
import { parseConfigSnapshot } from './parse-config-snapshot';
import { ConfigVersioningError } from './config-versioning.error';

/*
 * W3.68 (`BA-config-versioning-16`): a config version carried three copies of the same
 * content and nothing ever removed them. The retention executor writes a **shell** that
 * keeps the audit story (number, status, dates, scopes, rollback origin) and drops the
 * configuration, the import metadata and the identity. What has to hold here:
 *
 * 1. the shell is still parseable, so list/detail keep working for an expired row;
 * 2. the content really is gone (settings, rules, services, schemas, templates);
 * 3. the recomputed fingerprint keeps the W3.67 verdict `ok` - the row is still exactly
 *    what this application wrote, it is just empty;
 * 4. every decision path refuses it by name (`CONFIG_SNAPSHOT_REDACTED`) instead of
 *    reporting a mass deletion.
 */

const capturedAt = '2024-03-01T09:15:00.000Z';

describe('config snapshot redaction', () => {
  const snapshot = createConfigSnapshotFixture();

  it('empties every content section and keeps the shell', () => {
    const redacted = redactConfigSnapshot(
      { ...snapshot, capturedAt },
      new Date('2027-01-01T00:00:00.000Z'),
    );

    // The shell.
    expect(redacted.schemaVersion).toBe(1);
    expect(redacted.capturedAt).toBe(capturedAt);
    expect(redacted.scopes).toEqual(snapshot.scopes);
    expect(redacted.rollbackOfVersion).toBeNull();

    // The content.
    expect(snapshot.settings['private.ticket.forms.enabled']).toBe(true);
    expect(redacted.settings).toEqual({});
    expect(redacted.routing.rules).toEqual([]);
    expect(redacted.routing.configuration.unroutedQueueOwnerRole).toBe('[redacted]');
    expect(redacted.sla.calendars).toEqual([]);
    expect(redacted.sla.profiles).toEqual([]);
    expect(redacted.sla.priorityMatrix).toEqual([]);
    expect(redacted.catalog.services).toEqual([]);
    expect(redacted.forms.versions).toEqual([]);
    expect(redacted.references.groups).toEqual([]);
    expect(redacted.templates?.responseTemplates).toEqual([]);
    expect(redacted.templates?.playbooks).toEqual([]);
  });

  it('stays a valid snapshot, so the read paths keep working on an expired row', () => {
    const redacted = redactConfigSnapshot(snapshot, new Date('2027-01-01T00:00:00.000Z'));
    expect(() => parseConfigSnapshot(redacted)).not.toThrow();
    // The template section is optional; the parser accepts the empty one.
    expect(parseConfigSnapshot(redacted).capturedAt).toBe(snapshot.capturedAt);
  });

  it('keeps the rollback origin and the scopes, and survives a malformed stored value', () => {
    const redacted = redactConfigSnapshot(
      { scopes: ['settings', 7], rollbackOfVersion: 12 },
      new Date('2027-01-01T00:00:00.000Z'),
    );
    expect(redacted.scopes).toEqual(['settings']);
    expect(redacted.rollbackOfVersion).toBe(12);
    // No usable `capturedAt`: the row's own instant is the honest fallback.
    expect(redacted.capturedAt).toBe('2027-01-01T00:00:00.000Z');

    const fromGarbage = redactConfigSnapshot('not a snapshot', new Date('2027-01-01T00:00:00.000Z'));
    expect(fromGarbage.scopes).toEqual([]);
    expect(fromGarbage.rollbackOfVersion).toBeNull();
  });

  it('leaves the W3.67 integrity verdict at `ok` because the hash is rewritten with it', () => {
    const redacted = redactConfigSnapshot(snapshot, new Date('2027-01-01T00:00:00.000Z'));
    const integrity = computeConfigSnapshotIntegrity(redacted);
    expect(
      readConfigSnapshotIntegrityState({
        version: 4,
        snapshot: redacted,
        snapshotHash: integrity.hash,
        snapshotBytes: integrity.bytes,
      }),
    ).toBe('ok');
    // The redacted snapshot is smaller than the fixture: this is the point of the job.
    expect(integrity.bytes).toBeLessThan(computeConfigSnapshotIntegrity(snapshot).bytes);
  });

  it('refuses an expired version by name on every decision path', () => {
    const redactedAt = new Date('2027-01-01T00:00:00.000Z');
    expect(isConfigSnapshotRedacted({ version: 4, snapshotRedactedAt: null })).toBe(false);
    expect(() =>
      assertConfigSnapshotRetained({ version: 4, snapshotRedactedAt: null }),
    ).not.toThrow();

    expect(isConfigSnapshotRedacted({ version: 4, snapshotRedactedAt: redactedAt })).toBe(true);
    try {
      assertConfigSnapshotRetained({ version: 4, snapshotRedactedAt: redactedAt });
      throw new Error('expected the guard to refuse the version');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigVersioningError);
      expect((error as ConfigVersioningError).code).toBe('CONFIG_SNAPSHOT_REDACTED');
      expect((error as ConfigVersioningError).context).toEqual({
        version: 4,
        redactedAt: redactedAt.toISOString(),
      });
    }
  });

  it('keeps import provenance and drops the step-up identity, the mappings and the checksum', () => {
    const meta = redactConfigImportMeta({
      sourceEnvironment: 'production',
      sourceVersion: 12,
      exportedAt: '2026-11-02T10:00:00.000Z',
      appVersion: '1.4.2',
      packageId: 'pkg-1',
      checksum: 'sha256:abc',
      signature: 'hmac:def',
      signatureKeyId: 'key-1',
      stepUp: { subjectId: 'user-9', method: 'TOTP', reason: 'export for DR' },
      mappings: { service: { vpn: 'service-vpn' } },
      created: 12,
      skipped: 3,
    });
    expect(meta).toEqual({
      sourceEnvironment: 'production',
      sourceVersion: 12,
      exportedAt: '2026-11-02T10:00:00.000Z',
      appVersion: '1.4.2',
      packageId: 'pkg-1',
      signature: 'hmac:def',
      signatureKeyId: 'key-1',
      created: 12,
      skipped: 3,
      redacted: '[redacted]',
    });
    expect(meta).not.toHaveProperty('stepUp');
    expect(meta).not.toHaveProperty('mappings');
    expect(meta).not.toHaveProperty('checksum');
    // Nothing usable: no fabricated metadata.
    expect(redactConfigImportMeta(null)).toBeNull();
    expect(redactConfigImportMeta([1, 2])).toBeNull();
  });

  it('drops the shadow actor and keeps the counters that are the evidence', () => {
    expect(
      redactConfigShadowResult({
        sampleSize: 200,
        routingGroupMismatches: 3,
        ticketsWithMismatch: 4,
        mismatchRatio: 0.02,
        maxMismatchRatio: 0.05,
        policyVersion: 2,
        accepted: true,
        reason: 'accepted',
        runAt: '2026-12-01T10:00:00.000Z',
        actorUserId: 'user-9',
      }),
    ).toEqual({
      sampleSize: 200,
      routingGroupMismatches: 3,
      ticketsWithMismatch: 4,
      mismatchRatio: 0.02,
      maxMismatchRatio: 0.05,
      policyVersion: 2,
      accepted: true,
      reason: 'accepted',
      runAt: '2026-12-01T10:00:00.000Z',
    });
    expect(redactConfigShadowResult(null)).toBeNull();
    expect(redactConfigShadowResult('accepted')).toBeNull();
  });
});
