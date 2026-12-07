import { changeLogActions } from './change-log.constants';
import {
  changeLogDiffVersions,
  currentChangeLogDiffVersion,
} from './change-log-diff-version';
import type { ChangeLogDiffPayload, ChangeLogAction } from './change-log.types';
import { readChangeLogDiffEntries } from './read-change-log-diff-entry';
import { readJsonValue } from './read-json-value';

/**
 * W3.75 (`BA-clog-11`): the persisted diff is interpreted, not cast.
 *
 * `ChangeLog.diff` is a `Json` column. Prisma hands it back as `unknown`, and
 * every reader used to turn it into `ChangeLogDiffPayload` with `as` — so the
 * shape of the row was decided by whichever build wrote it, and a row that did
 * not match the current one was read as if it did. The visible failure was
 * quiet: a missing `action` became `update`, a missing `changes` became "no
 * changes", a `before` that was not JSON became whatever the renderer did with
 * it. Three different rows produced the same innocent-looking output.
 *
 * This module answers one question — *can this row be interpreted, and under
 * which rules?* — and says so, instead of choosing values. The reader then has
 * three honest outcomes:
 *
 * - `current`: written by this build (or a compatible one), interpreted strictly;
 * - `legacy`: written before the version existed, interpreted with the tolerant
 *   rules of that writer — the row is history and must stay visible;
 * - `unsupported`: written by a **newer** build. Refusing to guess is the point:
 *   a future action name or a future key would otherwise be silently read as
 *   today's meaning;
 * - `invalid`: the row cannot be read even tolerantly (not an object, a version
 *   that is not a version, an action that is not an action, a snapshot that is
 *   not JSON). `diff` is `null`, because an empty diff is a claim — "nothing
 *   changed" — and this row does not make that claim.
 */
export type ChangeLogDiffReadStatus = 'current' | 'legacy' | 'unsupported' | 'invalid';

export type ChangeLogDiffRead = {
  readonly status: ChangeLogDiffReadStatus;
  /** Declared version; `null` for a row written before the field existed. */
  readonly version: number | null;
  /** Number of `changes` entries the reader refused. */
  readonly droppedEntries: number;
  /** Why the row could not be read. Present only for `unsupported` and `invalid`. */
  readonly reason: string | null;
};

export type ParsedChangeLogDiff = ChangeLogDiffRead & {
  readonly diff: ChangeLogDiffPayload | null;
};

/**
 * `entityType`/`entityId` are the row's own columns and are the only values a
 * reader may fall back to: they are not part of the untrusted JSON.
 */
export type ChangeLogDiffSubject = {
  readonly entityType: string;
  readonly entityId: string;
};

export function parsePersistedChangeLogDiff(
  raw: unknown,
  subject: ChangeLogDiffSubject,
): ParsedChangeLogDiff {
  const record = asRecord(raw);
  if (record === null) {
    return unreadable('invalid', null, 'the persisted diff is not an object');
  }
  const version = readVersion(record);
  if (version.kind === 'invalid') {
    return unreadable('invalid', version.value, version.reason);
  }
  if (version.kind === 'unsupported') {
    return unreadable(
      'unsupported',
      version.value,
      `the diff was written by version ${String(version.value)}; this build reads up to ${currentChangeLogDiffVersion}`,
    );
  }
  /*
    A row without `version` is read as `legacy`. That is not a guess: it is the
    only writer this build can account for, and the tolerant reader accepts both
    entry spellings it produced (with and without `op`).
  */
  const status: 'current' | 'legacy' = version.kind === 'current' ? 'current' : 'legacy';
  const strict = status === 'current';

  const action = readAction(record, strict);
  if (action === null) {
    return unreadable('invalid', version.value, 'the diff action is not a known action');
  }
  const before = readJsonValue(record.before);
  if (record.before !== undefined && !before.ok) {
    return unreadable('invalid', version.value, `before: ${before.reason}`);
  }
  const after = readJsonValue(record.after);
  if (record.after !== undefined && !after.ok) {
    return unreadable('invalid', version.value, `after: ${after.reason}`);
  }
  const changes = readChanges(record.changes, strict);
  if (changes === null) {
    return unreadable('invalid', version.value, 'changes is not an array');
  }
  const redactedPaths = readRedactedPaths(record.redactedPaths);
  return {
    status,
    version: version.value,
    droppedEntries: changes.dropped,
    reason: null,
    diff: {
      action,
      resourceType: readResource(record.resourceType, subject.entityType),
      resourceId: readResource(record.resourceId, subject.entityId),
      before: before.ok ? before.value : null,
      after: after.ok ? after.value : null,
      changes: changes.entries,
      ...(redactedPaths === undefined ? {} : { redactedPaths }),
    },
  };
}

function unreadable(
  status: 'unsupported' | 'invalid',
  version: number | null,
  reason: string,
): ParsedChangeLogDiff {
  return { status, version, droppedEntries: 0, reason, diff: null };
}

type VersionRead =
  | { readonly kind: 'legacy'; readonly value: null }
  | { readonly kind: 'current'; readonly value: number }
  | { readonly kind: 'unsupported'; readonly value: number }
  | { readonly kind: 'invalid'; readonly value: number | null; readonly reason: string };

function readVersion(record: { readonly [key: string]: unknown }): VersionRead {
  if (!Object.prototype.hasOwnProperty.call(record, 'version')) {
    return { kind: 'legacy', value: null };
  }
  const raw = record.version;
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    return {
      kind: 'invalid',
      value: null,
      reason: 'the diff version is not an integer',
    };
  }
  if (raw === changeLogDiffVersions.v2) {
    return { kind: 'current', value: raw };
  }
  if (raw === changeLogDiffVersions.legacy) {
    return { kind: 'legacy', value: null };
  }
  if (raw > currentChangeLogDiffVersion) {
    return { kind: 'unsupported', value: raw };
  }
  return { kind: 'invalid', value: raw, reason: `version ${raw} is not a diff version` };
}

/**
 * The current writer validates the action before writing, so in a `current` row a
 * missing action is corruption. A legacy row predates that check, and falling back
 * to `update` is what every reader has always done for it — refusing instead would
 * hide a real row over a formatting detail, so the fallback is kept **and only for
 * legacy rows**. An action that is present but unknown is never normalized: that is
 * a name this build cannot read, not a missing one.
 */
function readAction(
  record: { readonly [key: string]: unknown },
  strict: boolean,
): ChangeLogAction | null {
  const allowed: readonly unknown[] = Object.values(changeLogActions);
  const raw = record.action;
  if (allowed.includes(raw)) {
    return raw as ChangeLogAction;
  }
  if (raw === undefined && !strict) {
    return changeLogActions.update;
  }
  return null;
}

function readChanges(
  raw: unknown,
  strict: boolean,
): { readonly entries: ChangeLogDiffPayload['changes']; readonly dropped: number } | null {
  if (!Array.isArray(raw)) {
    /* A legacy row may predate `changes` altogether; an empty list is the only
       honest reading of "there is no list", and the status still says `legacy`. */
    return strict ? null : { entries: [], dropped: 0 };
  }
  const entries = readChangeLogDiffEntries(raw);
  return { entries, dropped: raw.length - entries.length };
}

/**
 * `redactedPaths` is metadata, not content: a path that is not a string is
 * dropped rather than turning the whole row unreadable, and the list is absent
 * when nothing was redacted — the writer's own spelling, kept so a re-read row
 * looks like the row that was written.
 */
function readRedactedPaths(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const paths = raw.filter((path): path is string => typeof path === 'string');
  return paths.length === 0 ? undefined : paths;
}

function readResource(raw: unknown, fallback: string): string {
  return typeof raw === 'string' && raw.trim().length > 0 ? raw : fallback;
}

function asRecord(raw: unknown): { readonly [key: string]: unknown } | null {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as { readonly [key: string]: unknown })
    : null;
}
