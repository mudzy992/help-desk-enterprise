import type {
  ChangeLogCompactDiffEntry,
  ChangeLogDiffEntry,
  ChangeLogDiffPayload,
} from './change-log.types';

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
  /**
   * W3.76 (`BA-clog-12`): the content is **gone by policy**, and the row says so.
   *
   * Retention and erasure replace the diff instead of editing it, and the database
   * trigger marks the row `sealedAt` because the content that produced its hash is
   * the content being removed. Until now the replacement was `{ redacted: "[redacted]" }`
   * — a shape no version promised, which the reader could only call "unreadable".
   * The sealed payload answers the question the reader actually has: *why* is
   * there nothing here?
   */
  sealed: 3,
  /**
   * W3.77 (`BA-clog-13`): the content is stored **once**.
   *
   * A `v2` row carried the same value up to three times: in `before`, in `after`
   * and again in the `before`/`after` of the `changes` entry that described it.
   * For a ticket with a long description the third copy is the whole description
   * — on every update, in the table that is never deleted.
   *
   * The value in a `changes` entry is not information, it is a **lookup**: the
   * same value sits at that path in the snapshots the row already stores. So the
   * persisted entry keeps `{ op, path }` and the reader resolves the two sides
   * from `before`/`after` (the snapshots stay whole: retention scrubbers,
   * anonymisation and the read API all walk them, and a delta snapshot would make
   * every one of them reconstruct state before it could read it).
   *
   * The saving is exact rather than approximated: a value that appears in
   * `changes` appears at the same path in a snapshot, so removing it cannot lose
   * anything — it can only fail to resolve, and the reader counts that instead of
   * showing a value it does not have.
   */
  compact: 4,
} as const;

export type ChangeLogDiffVersion =
  (typeof changeLogDiffVersions)[keyof typeof changeLogDiffVersions];

/** The version this build writes for an ordinary change. */
export const currentChangeLogDiffVersion = changeLogDiffVersions.compact;

/**
 * W3.76 (`BA-clog-12`): the highest version this build can **read**. Sealed rows
 * are not written by the recorder, but they are written by retention and erasure,
 * so a reader that did not know version 3 would report every redacted row as
 * "from a newer build".
 */
export const maximumSupportedChangeLogDiffVersion = changeLogDiffVersions.compact;

/**
 * W3.77 (`BA-clog-13`): versions whose `changes` entries carry no values, so the
 * reader has to resolve them from the snapshots. Listed as a set rather than
 * "the current one" because the next writer will have its own version and the
 * question for this one is only "does this row spell its entries compactly".
 */
export const compactChangeLogDiffVersions: readonly number[] = [changeLogDiffVersions.compact];

/**
 * What is actually stored: the payload plus the version it was written under.
 * Kept as its own type so the writer cannot forget the field — `Record`-typed
 * casts are how the version went missing in the first place.
 */
export type PersistedChangeLogDiff = Omit<ChangeLogDiffPayload, 'changes'> & {
  readonly version: ChangeLogDiffVersion;
  /**
   * W3.77 (`BA-clog-13`): either spellings the column can legitimately hold —
   * entries that carry their values (v2 and older) or entries that name them
   * (v4). A type that promised only the first would force the writer to lie.
   */
  readonly changes: readonly (ChangeLogDiffEntry | ChangeLogCompactDiffEntry)[];
};

/**
 * W3.77 (`BA-clog-13`): what a compact row stores in `changes` — the operation
 * and the path, and nothing that the snapshots already say.
 */
export type PersistedCompactChangeLogDiff = Omit<ChangeLogDiffPayload, 'changes'> & {
  readonly version: typeof changeLogDiffVersions.compact;
  readonly changes: readonly ChangeLogCompactDiffEntry[];
};
