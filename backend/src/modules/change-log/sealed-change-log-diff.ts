import { changeLogDiffVersions } from './change-log-diff-version';

/**
 * W3.76 (`BA-clog-12`): the shape a row has **after** its content was removed by
 * policy.
 *
 * Retention and erasure do not edit a diff, they replace it: the value the row
 * described has outlived its policy, or belonged to a person who asked to be
 * forgotten. The row itself stays — deleting it would break the link every later
 * row depends on — and the database trigger marks it `sealedAt` in the same
 * statement, because the content that produced its hash is exactly the content
 * being removed.
 *
 * Until this package the replacement was `{ redacted: "[redacted]" }`: a shape no
 * version promised. A reader could only say "I cannot read this row", which is
 * true but useless — the honest answer is *"the content was removed by retention"*,
 * and that is a statement the row can carry.
 *
 * The timestamp is deliberately **not** part of the payload. `sealedAt` is set by
 * the database trigger inside the same statement, so it is one value for all rows
 * the statement touched; a second timestamp written by the application would be a
 * different instant pretending to be the same event.
 */
export type SealedChangeLogDiff = {
  readonly version: typeof changeLogDiffVersions.sealed;
  readonly sealed: { readonly reason: string };
};

/** Why a row was sealed. Values are stable: they are stored in the row. */
export const sealedChangeLogReasons = {
  /** A retention policy decided the value may no longer be kept. */
  retention: 'retention',
  /** The subject asked for erasure and the content named them. */
  erasure: 'erasure',
} as const;

export type SealedChangeLogReason =
  (typeof sealedChangeLogReasons)[keyof typeof sealedChangeLogReasons];

export function buildSealedChangeLogDiff(
  reason: SealedChangeLogReason | string,
): SealedChangeLogDiff {
  const normalized = typeof reason === 'string' ? reason.trim() : '';
  return {
    version: changeLogDiffVersions.sealed,
    sealed: {
      reason: normalized.length === 0 ? sealedChangeLogReasons.retention : normalized,
    },
  };
}

/**
 * Rows sealed before this package carry `{ redacted: "[redacted]" }` — one key,
 * written by the retention executors. It is recognised by that exact shape rather
 * than guessed from any JSON that happens to have a `redacted` field: a `v2` row
 * is never sealed *and* readable, and every other key combination stays
 * unreadable. Guessing here would be the same quiet reinterpretation the version
 * field exists to end.
 */
export function readLegacySealedMarker(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const record = raw as { readonly [key: string]: unknown };
  const keys = Object.keys(record);
  if (keys.length !== 1 || keys[0] !== 'redacted') {
    return null;
  }
  return typeof record.redacted === 'string' && record.redacted.trim().length > 0
    ? record.redacted
    : null;
}
