import { changeLogDiffOperations } from './change-log.constants';
import { isValidChangeLogPath } from './change-log-path';
import type { ChangeLogCompactDiffEntry, ChangeLogDiffEntry, JsonValue } from './change-log.types';
import { readJsonValue } from './read-json-value';
import {
  resolveChangeLogPathValue,
  unresolvedChangeLogPath,
  type ChangeLogPathResolution,
} from './resolve-change-log-path';

/**
 * W3.17 (`BA-clog-01`): reads persisted diff entries back into the op model.
 *
 * Rows written before this package carry `{ path, before, after }` with `null`
 * standing in for both "the path did not exist" and "the value is null". That
 * information is gone, and inventing it here would be worse than saying so: a
 * legacy row is read as `replace`, which is the only operation that keeps both
 * values without claiming to know which side was missing. New rows carry `op`
 * and are read as written.
 *
 * W3.18 (`BA-clog-02`): the empty path is the root of the value (a whole
 * snapshot replaced, `{}` <-> `[]`), so it is a valid path and not a malformed
 * entry.
 *
 * W3.70 (`BA-clog-06`): a path must be a well-formed JSON Pointer (or a legacy
 * dot path). A corrupted pointer — `~2`, a bare `~` — is dropped instead of being
 * displayed as if it named a value: a reader that keeps the path is asked to
 * render a location that cannot exist.
 *
 * W3.75 (`BA-clog-11`): the sides are **validated** as JSON before they are read,
 * not cast to `JsonValue`. A value that is not JSON cannot be rendered as a
 * change, and passing it on only moves the failure into the UI. The path and the
 * shape rules are the same for every version; what changes with the version is
 * how strictly the payload around these entries is read
 * (`parse-persisted-change-log-diff.ts`).
 */
export function readChangeLogDiffEntries(
  changes: unknown,
): readonly ChangeLogDiffEntry[] {
  if (!Array.isArray(changes)) {
    return [];
  }
  return changes.flatMap((raw) => {
    const entry = readChangeLogDiffEntry(raw);
    return entry === null ? [] : [entry];
  });
}

export function readChangeLogDiffEntry(
  raw: unknown,
): ChangeLogDiffEntry | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const record = raw as { readonly [key: string]: unknown };
  const path = record.path;
  if (typeof path !== 'string' || !isValidChangeLogPath(path)) {
    return null;
  }
  const op = record.op;
  if (op === changeLogDiffOperations.add) {
    const after = readJsonValue(record.after);
    return has(record, 'after') && after.ok
      ? { op: 'add', path, after: after.value }
      : null;
  }
  if (op === changeLogDiffOperations.remove) {
    const before = readJsonValue(record.before);
    return has(record, 'before') && before.ok
      ? { op: 'remove', path, before: before.value }
      : null;
  }
  if (op === changeLogDiffOperations.replace) {
    const sides = readBothSides(record);
    return sides === null
      ? null
      : { op: 'replace', path, before: sides.before, after: sides.after };
  }
  if (op !== undefined) {
    return null;
  }
  // No `op`: a row written before the op model existed. Both sides are required,
  // because `replace` is the only reading that does not invent a missing side.
  const sides = readBothSides(record);
  return sides === null
    ? null
    : { op: 'replace', path, before: sides.before, after: sides.after };
}

function readBothSides(
  record: { readonly [key: string]: unknown },
): { readonly before: JsonValue; readonly after: JsonValue } | null {
  if (!has(record, 'before') || !has(record, 'after')) {
    return null;
  }
  const before = readJsonValue(record.before);
  const after = readJsonValue(record.after);
  if (!before.ok || !after.ok) {
    return null;
  }
  return { before: before.value, after: after.value };
}

function has(record: { readonly [key: string]: unknown }, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/**
 * W3.77 (`BA-clog-13`): a compact entry stores `{ op, path }`, and the reader
 * puts the two sides back from the row's own snapshots.
 *
 * The entry is refused when the path does not resolve on the side the operation
 * needs: a `remove` whose value is not in `before`, an `add` whose value is not in
 * `after`, a `replace` missing either side. An entry without a value would render
 * as "the field changed to undefined" — a change nobody made.
 */
export type ChangeLogSnapshots = {
  readonly before: JsonValue | null;
  readonly after: JsonValue | null;
};

export function readCompactChangeLogDiffEntry(
  raw: unknown,
  snapshots: ChangeLogSnapshots,
): ChangeLogDiffEntry | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const record = raw as { readonly [key: string]: unknown };
  const path = record.path;
  if (typeof path !== 'string' || !isValidChangeLogPath(path)) {
    return null;
  }
  const op = record.op;
  if (op === changeLogDiffOperations.add) {
    const after = readSide(snapshots.after, path);
    return after.ok ? { op: 'add', path, after: after.value } : null;
  }
  if (op === changeLogDiffOperations.remove) {
    const before = readSide(snapshots.before, path);
    return before.ok ? { op: 'remove', path, before: before.value } : null;
  }
  if (op !== changeLogDiffOperations.replace) {
    return null;
  }
  const before = readSide(snapshots.before, path);
  const after = readSide(snapshots.after, path);
  return before.ok && after.ok
    ? { op: 'replace', path, before: before.value, after: after.value }
    : null;
}

export function readCompactChangeLogDiffEntries(
  changes: unknown,
  snapshots: ChangeLogSnapshots,
): readonly ChangeLogDiffEntry[] {
  if (!Array.isArray(changes)) {
    return [];
  }
  return changes.flatMap((raw) => {
    const entry = readCompactChangeLogDiffEntry(raw, snapshots);
    return entry === null ? [] : [entry];
  });
}

function readSide(
  snapshot: JsonValue | null,
  path: string,
): ChangeLogPathResolution {
  return snapshot === null
    ? unresolvedChangeLogPath
    : resolveChangeLogPathValue(snapshot, path);
}

export type { ChangeLogCompactDiffEntry };
