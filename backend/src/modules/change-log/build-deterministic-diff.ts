import { canonicalizeJsonStable } from './canonicalize-json';
import { compareCanonicalJsonStrings } from './canonical-json-order';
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
 * W3.71 (`BA-clog-07`): array elements are **not** compared by position any more —
 * an array is compared as one value (see `diffNode`).
 *
 * W3.70 (`BA-clog-06`): every path is an RFC 6901 JSON Pointer (`change-log-path.ts`),
 * so a key that contains a dot or a slash no longer shares a path with a nested
 * one and the two changes stay two rows.
 */
export function buildDeterministicDiff(
  before: JsonValue,
  after: JsonValue,
): readonly ChangeLogDiffEntry[] {
  /*
    W3.81 (`BA-clog-17`): both the key order inside the snapshots and the order of the
    entries are decided by code point, not by the runtime's collation. `localeCompare`
    put `'/a-b'` next to `'/ab'` and `'/A'` next to `'/a'`, which is an index a human
    reads and not an order a digest can commit to.
  */
  return diffNode(
    canonicalizeJsonStable(before),
    canonicalizeJsonStable(after),
    changeLogRootPath,
  ).sort((left, right) => compareCanonicalJsonStrings(left.path, right.path));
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
    // W3.71 (`BA-clog-07`): a list is one value. Comparing it by position claims an
    // identity positions do not carry — an insert at the front makes every element
    // after it "changed", a reorder turns one move into N replacements, and both
    // name a value at a path that holds something else on the other side. The
    // honest statement is that the list is not the list it was, so the whole array
    // is one `replace` at its own path. Element identity would need keyed paths
    // (`/rules/<id>`), which are not RFC 6901 pointers into an array and would
    // bring back the second path language W3.70 removed; see the package doc.
    return jsonEquals(before, after) ? [] : [{ op: 'replace', path, before, after }];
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
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].sort(
    compareCanonicalJsonStrings,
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
