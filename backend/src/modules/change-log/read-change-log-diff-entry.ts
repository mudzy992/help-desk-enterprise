import { changeLogDiffOperations } from './change-log.constants';
import { isValidChangeLogPath } from './change-log-path';
import type { ChangeLogDiffEntry, JsonValue } from './change-log.types';
import { readJsonValue } from './read-json-value';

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
