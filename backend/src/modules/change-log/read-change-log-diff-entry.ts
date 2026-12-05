import { changeLogDiffOperations } from './change-log.constants';
import { isValidChangeLogPath } from './change-log-path';
import type {
  ChangeLogDiffEntry,
  JsonValue,
} from './change-log.types';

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
    return has(record, 'after')
      ? { op: 'add', path, after: record.after as JsonValue }
      : null;
  }
  if (op === changeLogDiffOperations.remove) {
    return has(record, 'before')
      ? { op: 'remove', path, before: record.before as JsonValue }
      : null;
  }
  if (op === changeLogDiffOperations.replace) {
    return has(record, 'before') && has(record, 'after')
      ? {
          op: 'replace',
          path,
          before: record.before as JsonValue,
          after: record.after as JsonValue,
        }
      : null;
  }
  if (op !== undefined) {
    return null;
  }
  return has(record, 'before') && has(record, 'after')
    ? {
        op: 'replace',
        path,
        before: record.before as JsonValue,
        after: record.after as JsonValue,
      }
    : null;
}

function has(record: { readonly [key: string]: unknown }, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}
