import { createHash } from 'node:crypto';
import {
  configSnapshotLimits,
  configVersioningErrorCodes,
} from './config-versioning.constants';
import { ConfigVersioningError } from './config-versioning.error';
import { parseConfigSnapshot } from './parse-config-snapshot';
import type { ConfigSnapshot } from './config-versioning.types';
import type { ConfigVersionRecord } from './to-config-version-response';

/**
 * W3.67 (`BA-config-versioning-15`): a snapshot had no size budget and no fingerprint.
 *
 * `ConfigVersion.snapshot` is JSONB written once and read for years. Nothing in the row
 * said how large it was or what it contained: an installation that grew an unbounded
 * settings map made every list, diff and activation a multi-megabyte read, and a row
 * edited outside the application (manual SQL, a partial restore, a corrupted page) was
 * indistinguishable from a genuine one — the parser only checks *shape*, so a tampered
 * snapshot with the same shape would have been applied to live state.
 *
 * The fingerprint is a SHA-256 over a **canonical** serialization: keys sorted by code
 * unit, so the hash describes the content and not the key order that JSONB happens to
 * return. `canonicalizeJson` from the change-log sorts with `localeCompare`, which
 * depends on the ICU collation of the process; a hash that must match across
 * environments and Node versions cannot afford that, so this module sorts on its own.
 */
export type ConfigSnapshotIntegrity = {
  readonly hash: string;
  readonly bytes: number;
};

/**
 * What the read path can say about a stored snapshot:
 *
 * - `ok` — a hash was recorded and it still matches: the row is what this application
 *   wrote.
 * - `untracked` — the row predates W3.67 (or was inserted by hand), so there is nothing
 *   to compare against. Reported honestly rather than assumed to be fine; the backfill
 *   CLI exists to remove this state.
 * - `corrupt` — a hash was recorded and does not match. The snapshot is refused.
 */
export type ConfigSnapshotIntegrityState = 'ok' | 'untracked' | 'corrupt';

type SnapshotCarrier = Pick<
  ConfigVersionRecord,
  'version' | 'snapshot' | 'snapshotHash' | 'snapshotBytes'
>;

function compareCodeUnits(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** Deterministic serialization: object keys sorted, arrays kept in order. */
export function canonicalSnapshotJson(value: unknown): string {
  return JSON.stringify(sortForCanonicalJson(value));
}

function sortForCanonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => sortForCanonicalJson(entry));
  if (value === null || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort(compareCodeUnits)) {
    sorted[key] = sortForCanonicalJson(record[key]);
  }
  return sorted;
}

export function computeConfigSnapshotIntegrity(snapshot: unknown): ConfigSnapshotIntegrity {
  const json = canonicalSnapshotJson(snapshot);
  return {
    hash: createHash('sha256').update(json, 'utf8').digest('hex'),
    bytes: Buffer.byteLength(json, 'utf8'),
  };
}

/**
 * The write-time budget: a snapshot this installation captures is refused **before** it
 * becomes a row, so no oversized version can ever be activated, diffed or exported.
 */
export function assertConfigSnapshotWithinBudget(
  snapshot: unknown,
): ConfigSnapshotIntegrity {
  const integrity = computeConfigSnapshotIntegrity(snapshot);
  if (integrity.bytes > configSnapshotLimits.maxBytes) {
    throw new ConfigVersioningError(
      configVersioningErrorCodes.snapshotTooLarge,
      undefined,
      { bytes: integrity.bytes, maxBytes: configSnapshotLimits.maxBytes },
    );
  }
  return integrity;
}

/**
 * The diff budget: a diff returns **both** snapshots, so the pair has to fit. Checked
 * against the stored size when the row carries one and against a fresh serialization
 * for legacy rows, because a table without the column yet is exactly the case where the
 * size is still unknown.
 */
export function assertConfigSnapshotWithinDiffBudget(record: SnapshotCarrier): void {
  const bytes =
    record.snapshotBytes ?? computeConfigSnapshotIntegrity(record.snapshot).bytes;
  if (bytes > configSnapshotLimits.diffMaxBytes) {
    throw new ConfigVersioningError(
      configVersioningErrorCodes.snapshotTooLarge,
      undefined,
      {
        scope: 'diff',
        version: record.version,
        bytes,
        maxBytes: configSnapshotLimits.diffMaxBytes,
      },
    );
  }
}

/**
 * Compares the stored JSON with the hash written next to it. Legate rows (no hash) are
 * accepted and reported as `untracked`; a mismatch is a refusal, never a warning.
 */
export function readConfigSnapshotIntegrityState(
  record: SnapshotCarrier,
): ConfigSnapshotIntegrityState {
  if (record.snapshotHash === null || record.snapshotHash === undefined) {
    return 'untracked';
  }
  const actual = computeConfigSnapshotIntegrity(record.snapshot);
  return actual.hash === record.snapshotHash ? 'ok' : 'corrupt';
}

export function assertConfigSnapshotUnmodified(record: SnapshotCarrier): void {
  const state = readConfigSnapshotIntegrityState(record);
  if (state !== 'corrupt') return;
  const actual = computeConfigSnapshotIntegrity(record.snapshot);
  throw new ConfigVersioningError(
    configVersioningErrorCodes.snapshotCorrupted,
    undefined,
    {
      version: record.version,
      expectedHash: record.snapshotHash,
      actualHash: actual.hash,
      expectedBytes: record.snapshotBytes ?? null,
      actualBytes: actual.bytes,
    },
  );
}

/**
 * The one way to turn a stored row into a snapshot for a decision: verify the
 * fingerprint, then parse. A tampered row is `CONFIG_SNAPSHOT_CORRUPTED` (409) and is
 * never applied, diffed, exported or shown as content.
 */
export function readVerifiedConfigSnapshot(record: SnapshotCarrier): ConfigSnapshot {
  assertConfigSnapshotUnmodified(record);
  return parseConfigSnapshot(record.snapshot);
}

/** Summary for list rows: cheap, defensive, and it never throws. */
export function readConfigSnapshotSummary(record: SnapshotCarrier): {
  readonly integrity: ConfigSnapshotIntegrityState;
  readonly rollbackOfVersion: number | null;
  readonly bytes: number | null;
} {
  const integrity = readConfigSnapshotIntegrityState(record);
  const snapshot = record.snapshot;
  const rollbackOfVersion =
    snapshot !== null && typeof snapshot === 'object' && !Array.isArray(snapshot)
      ? (snapshot as { readonly rollbackOfVersion?: unknown }).rollbackOfVersion
      : undefined;
  return {
    integrity,
    rollbackOfVersion:
      integrity === 'corrupt'
        ? null
        : typeof rollbackOfVersion === 'number'
          ? rollbackOfVersion
          : null,
    bytes: record.snapshotBytes ?? null,
  };
}
