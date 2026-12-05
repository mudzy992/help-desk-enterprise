import {
  assertConfigSnapshotUnmodified,
  assertConfigSnapshotWithinBudget,
  assertConfigSnapshotWithinDiffBudget,
  canonicalSnapshotJson,
  computeConfigSnapshotIntegrity,
  readConfigSnapshotIntegrityState,
  readConfigSnapshotSummary,
  readVerifiedConfigSnapshot,
} from './config-snapshot-integrity';
import { configSnapshotLimits, configVersioningErrorCodes } from './config-versioning.constants';
import { ConfigVersioningError } from './config-versioning.error';
import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import type { ConfigVersionRecord } from './to-config-version-response';

/*
 * W3.67 (`BA-config-versioning-15`): a snapshot was bytes in a JSONB column with no
 * fingerprint and no budget. A row edited outside the application looked exactly like a
 * genuine one - and would have been applied to live state - while an installation that
 * grew an unbounded settings map paid for the size on every list, diff and activation.
 *
 * The hash must describe the content, not the key order JSONB returns, so these tests
 * pin canonicalization, the size budget and the three read states.
 */
const snapshot = createConfigSnapshotFixture();

function record(overrides: Partial<ConfigVersionRecord> = {}): ConfigVersionRecord {
  return {
    id: 'version-7',
    version: 7,
    status: 'DRAFT',
    snapshot,
    releaseNotes: null,
    createdByUserId: null,
    activatedAt: null,
    createdAt: new Date('2026-12-07T08:00:00.000Z'),
    updatedAt: new Date('2026-12-07T08:00:00.000Z'),
    importMeta: null,
    shadowedAt: null,
    shadowedByUserId: null,
    shadowResult: null,
    snapshotHash: null,
    snapshotBytes: null,
    ...overrides,
  };
}

function fingerprintOf(value: unknown): { hash: string; bytes: number } {
  return computeConfigSnapshotIntegrity(value);
}

describe('snapshot fingerprint (W3.67)', () => {
  it('hashes the content, not the key order the database returns', () => {
    const left = { b: 1, a: { d: [1, 2], c: 'x' } };
    const right = { a: { c: 'x', d: [1, 2] }, b: 1 };

    expect(canonicalSnapshotJson(left)).toBe('{"a":{"c":"x","d":[1,2]},"b":1}');
    expect(fingerprintOf(left).hash).toBe(fingerprintOf(right).hash);
    expect(fingerprintOf(left).bytes).toBe(Buffer.byteLength(canonicalSnapshotJson(left)));
  });

  it('keeps array order significant and stable', () => {
    expect(fingerprintOf({ a: [1, 2] }).hash).not.toBe(fingerprintOf({ a: [2, 1] }).hash);
  });

  it('sorts on code units, not on the process locale', () => {
    // `localeCompare` orders "ä" next to "a" in some collations; a hash that must match
    // across environments cannot depend on that.
    expect(canonicalSnapshotJson({ ä: 1, z: 2, A: 3 })).toBe('{"A":3,"z":2,"ä":1}');
  });

  it('refuses a snapshot over the write budget before it becomes a row', () => {
    const oversized = { blob: 'x'.repeat(configSnapshotLimits.maxBytes) };
    try {
      assertConfigSnapshotWithinBudget(oversized);
      throw new Error('expected a refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigVersioningError);
      expect((error as ConfigVersioningError).code).toBe(
        configVersioningErrorCodes.snapshotTooLarge,
      );
      expect((error as ConfigVersioningError).context).toMatchObject({
        maxBytes: configSnapshotLimits.maxBytes,
      });
    }
    // A real snapshot is nowhere near the budget.
    expect(assertConfigSnapshotWithinBudget(snapshot).bytes).toBeLessThan(
      configSnapshotLimits.maxBytes,
    );
  });
});

describe('stored snapshot states (W3.67)', () => {
  it('says `untracked` when the row has no hash, and still parses it', () => {
    const row = record();
    expect(readConfigSnapshotIntegrityState(row)).toBe('untracked');
    expect(() => assertConfigSnapshotUnmodified(row)).not.toThrow();
    expect(readVerifiedConfigSnapshot(row).capturedAt).toBe(snapshot.capturedAt);
  });

  it('says `ok` when the stored hash matches the stored content', () => {
    const integrity = fingerprintOf(snapshot);
    const row = record({ snapshotHash: integrity.hash, snapshotBytes: integrity.bytes });

    expect(readConfigSnapshotIntegrityState(row)).toBe('ok');
    expect(readConfigSnapshotSummary(row)).toEqual({
      integrity: 'ok',
      rollbackOfVersion: snapshot.rollbackOfVersion,
      bytes: integrity.bytes,
    });
  });

  it('refuses a tampered row with the hashes it compared, and never parses it', () => {
    const integrity = fingerprintOf(snapshot);
    const tampered = {
      ...snapshot,
      settings: { ...snapshot.settings, 'public.maintenance.enabled': true },
    } as unknown as typeof snapshot;
    const row = record({
      snapshot: tampered,
      snapshotHash: integrity.hash,
      snapshotBytes: integrity.bytes,
    });

    expect(readConfigSnapshotIntegrityState(row)).toBe('corrupt');
    expect(readConfigSnapshotSummary(row)).toMatchObject({
      integrity: 'corrupt',
      rollbackOfVersion: null,
    });
    expect(() => readVerifiedConfigSnapshot(row)).toThrow(ConfigVersioningError);
    try {
      readVerifiedConfigSnapshot(row);
    } catch (error) {
      expect((error as ConfigVersioningError).code).toBe(
        configVersioningErrorCodes.snapshotCorrupted,
      );
      expect((error as ConfigVersioningError).context).toMatchObject({
        version: 7,
        expectedHash: integrity.hash,
      });
      expect((error as ConfigVersioningError).context?.actualHash).not.toBe(integrity.hash);
    }
  });

  it('summarises a malformed stored value without throwing - a list page must survive it', () => {
    const row = record({ snapshot: ['not', 'an', 'object'] as unknown });

    expect(readConfigSnapshotSummary(row)).toEqual({
      integrity: 'untracked',
      rollbackOfVersion: null,
      bytes: null,
    });
  });

  it('sizes a legacy row from its content before allowing a diff', () => {
    const oversized = { blob: 'x'.repeat(configSnapshotLimits.diffMaxBytes) };
    const row = record({ snapshot: oversized });
    expect(() => assertConfigSnapshotWithinDiffBudget(row)).toThrow(ConfigVersioningError);
    expect(() => assertConfigSnapshotWithinDiffBudget(record())).not.toThrow();
  });
});
