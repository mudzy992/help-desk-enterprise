import { canonicalizeJson } from './canonicalize-json';
import type { ChangeLogDiffEntry, JsonValue } from './change-log.types';

/**
 * The path of the value the diff was built for, e.g. a whole config snapshot.
 * `''` is the JSON Pointer root, which is what `BA-clog-06` will use for every
 * path once dot-segments are replaced.
 */
export const changeLogRootPath = '';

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
      diffNode(readKey(before, key), readKey(after, key), joinPath(path, key)),
    );
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const length = Math.max(before.length, after.length);
    return Array.from({ length }, (_, index) =>
      diffNode(
        index < before.length ? before[index] : ABSENT,
        index < after.length ? after[index] : ABSENT,
        joinPath(path, String(index)),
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

function joinPath(prefix: string, segment: string): string {
  return prefix.length === 0 ? segment : `${prefix}.${segment}`;
}

function jsonEquals(left: JsonValue, right: JsonValue): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
