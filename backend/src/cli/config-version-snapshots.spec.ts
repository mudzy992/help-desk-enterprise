import {
  formatSnapshotIntegrityReport,
  needsBackfill,
  summariseSnapshotIntegrity,
} from './config-version-snapshots';
import { computeConfigSnapshotIntegrity } from '../modules/config-versioning/config-snapshot-integrity';
import { createConfigSnapshotFixture } from '../modules/config-versioning/create-config-snapshot-fixture';

/*
 * W3.67 (`BA-config-versioning-15`): the migration added the columns, not the hashes.
 * The CLI is how existing rows stop being `untracked`, and it must never "repair" a
 * mismatch - the old hash is the evidence that the content moved.
 */
const snapshot = createConfigSnapshotFixture();
const integrity = computeConfigSnapshotIntegrity(snapshot);

function row(version: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `version-${version}`,
    version,
    snapshot,
    snapshotHash: integrity.hash,
    snapshotBytes: integrity.bytes,
    ...overrides,
  } as never;
}

describe('config-version-snapshots CLI (W3.67)', () => {
  it('counts the three states and names the corrupt versions', () => {
    const report = summariseSnapshotIntegrity([
      row(1),
      row(2, { snapshotHash: null, snapshotBytes: null }),
      row(3, { snapshot: { ...snapshot, capturedAt: '2020-01-01T00:00:00.000Z' } }),
    ]);

    expect(report).toEqual({
      checked: 3,
      ok: 1,
      untracked: 1,
      corrupt: 1,
      corruptVersions: [3],
    });

    const lines = formatSnapshotIntegrityReport(report);
    expect(lines[0]).toBe('checked=3 ok=1 untracked=1 corrupt=1');
    expect(lines[1]).toContain('CORRUPT versions: 3');
    expect(lines[2]).toContain('backfill');
  });

  it('does not ask for a backfill when everything is fingerprinted', () => {
    const report = summariseSnapshotIntegrity([row(1), row(2)]);
    expect(formatSnapshotIntegrityReport(report)).toEqual(['checked=2 ok=2 untracked=0 corrupt=0']);
    expect(needsBackfill(row(1))).toBe(false);
    expect(needsBackfill(row(1, { snapshotHash: null }))).toBe(true);
  });

  it('fingerprints only rows without a hash, and reports a mismatch instead of fixing it', () => {
    // The pure half of `backfill`: the decision is "hash is absent", never "hash differs".
    const legacy = row(4, { snapshotHash: null, snapshotBytes: null });
    expect(needsBackfill(legacy)).toBe(true);
    expect(computeConfigSnapshotIntegrity(snapshot)).toEqual(integrity);

    const tampered = row(5, {
      snapshot: { ...snapshot, capturedAt: '2020-01-01T00:00:00.000Z' },
    });
    expect(needsBackfill(tampered)).toBe(false);
  });
});
