import type { ChangeLogDiffPayload } from './change-log.types';

/**
 * W3.75 (`BA-clog-11`): which shape the JSON in `ChangeLog.diff` has.
 *
 * The column is `Json`, so the database stores whatever the writer produced and
 * hands it back as `unknown`. Every reader used to start with
 * `entry.diff as ChangeLogDiffPayload` — a cast, not a check — which meant the
 * shape was decided by whichever release happened to write the row: a row from a
 * newer build would be read as if it had this build's fields, a corrupted row
 * would be rendered with `undefined` in every slot, and a value that is not JSON
 * at all would be passed to the UI as if it were.
 *
 * The version lives *inside* the payload rather than in a column, because the
 * payload is what the reader is being asked to interpret, and the chain hash
 * commits to it (`computeChangeLogDiffDigest` runs over the whole diff). A row
 * whose version was rewritten no longer verifies, so the claim "this is a v2
 * diff" is covered by the same evidence as the change itself — and no migration
 * is needed to start writing it.
 */
export const changeLogDiffVersions = {
  /**
   * Rows written before this package carry no `version` key. They are read with
   * the tolerant rules of the writer that produced them (see
   * `parse-persisted-change-log-diff.ts`): an entry without `op` is a `replace`,
   * because the distinction between "missing" and `null` was already lost when
   * the row was written.
   */
  legacy: 1,
  /**
   * W3.17 onwards: `op` on every entry, `{add,remove,replace}` semantics,
   * optional `redactedPaths`. Rows written between `W3.17` and this package are
   * v2-shaped but unversioned, so they are read as legacy — the tolerant reader
   * accepts both entry spellings and loses nothing.
   */
  v2: 2,
} as const;

export type ChangeLogDiffVersion =
  (typeof changeLogDiffVersions)[keyof typeof changeLogDiffVersions];

/** The version this build writes. */
export const currentChangeLogDiffVersion = changeLogDiffVersions.v2;

/**
 * What is actually stored: the payload plus the version it was written under.
 * Kept as its own type so the writer cannot forget the field — `Record`-typed
 * casts are how the version went missing in the first place.
 */
export type PersistedChangeLogDiff = ChangeLogDiffPayload & {
  readonly version: ChangeLogDiffVersion;
};
