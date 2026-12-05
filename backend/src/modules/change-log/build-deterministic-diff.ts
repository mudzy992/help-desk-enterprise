import { canonicalizeJson } from './canonicalize-json';
import {
  changeLogRootPath,
  joinChangeLogPath,
} from './change-log-path';
import type { ChangeLogDiffEntry, JsonValue } from './change-log.types';

export { changeLogRootPath };

type Absent = typeof ABSENT;
const ABSENT = Symbol('absent');

type MaybeJson = JsonValue | Absent;

/**
 * W3.18 (`BA-clog-02`): containers have paths too.
 *
 * The flatten-based diff only emitted primitive leaves, so an empty object or
 * array left no trace: `{}` -> `{field: {}}`, `{field: []}` -> `{}`, `{}` -> `[]`
 * at the root and "primitive replaced by empty container" all produced an empty
 * diff (or only the half that happened to be a leaf).
 *
 * Diffing the node tree instead of a leaf map makes the container the node:
 *
 * - same kind on both sides (object/object, array/array) -> descend, so the
 *   container itself needs no entry and its children describe the change;
 * - a container against a primitive (or an object against an array) -> one
 *   `replace` at that path with both whole values, because there is no
 *   meaningful child-level reading of "this key became an empty array";
 * - present on one side only -> `add`/`remove` of the value as it is, empty
 *   container included.
 *
 * Array elements are still compared by position — keyed collection semantics is
 * `BA-clog-07`, deliberately not part of this package.
 *
 * W3.70 (`BA-clog-06`): every path is an RFC 6901 JSON Pointer (`change-log-path.ts`),
 * so a key that contains a dot or a slash no longer shares a path with a nested
 * one and the two changes stay two rows.
 */
export function buildDeterministicDiff(
  before: JsonValue,
  after: JsonValue,
): readonly ChangeLogDiffEntry[] {
  return diffNode(canonicalizeJson(before), canonicalizeJson(after), changeLogRootPath).sort(
    (left, right) => left.path.localeCompare(right.path),
  );
}

function diffNode(before: MaybeJson, after: MaybeJson, path: string): ChangeLogDiffEntry[] {
  if (before === ABSENT && after === ABSENT) {
    return [];
  }
  if (before === ABSENT) {
    return [{ op: 'add', path, after: after as JsonValue }];
  }
  if (after === ABSENT) {
    return [{ op: 'remove', path, before: before as JsonValue }];
  }
  if (isJsonObject(before) && isJsonObject(after)) {
    return unionKeys(before, after).flatMap((key) =>
      diffNode(readKey(before, key), readKey(after, key), joinChangeLogPath(path, key)),
    );
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const length = Math.max(before.length, after.length);
    return Array.from({ length }, (_, index) =>
      diffNode(
        index < before.length ? before[index] : ABSENT,
        index < after.length ? after[index] : ABSENT,
        joinChangeLogPath(path, String(index)),
      ),
    ).flat();
  }
  return jsonEquals(before, after)
    ? []
    : [{ op: 'replace', path, before, after }];
}

function isJsonObject(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unionKeys(
  left: { readonly [key: string]: JsonValue },
  right: { readonly [key: string]: JsonValue },
): readonly string[] {
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].sort((a, b) =>
    a.localeCompare(b),
  );
}

/**
 * `??` would turn a deliberate `null` into "absent" — exactly the conflation
 * `BA-clog-01` removed — so presence is asked of the object itself.
 */
function readKey(
  record: { readonly [key: string]: JsonValue },
  key: string,
): MaybeJson {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : ABSENT;
}

function jsonEquals(left: JsonValue, right: JsonValue): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
