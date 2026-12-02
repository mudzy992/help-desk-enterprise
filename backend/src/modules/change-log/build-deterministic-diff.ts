import { canonicalizeJson } from './canonicalize-json';
import { flattenJsonPaths } from './flatten-json-paths';
import type { ChangeLogDiffEntry, JsonValue } from './change-log.types';

/**
 * W3.17 (`BA-clog-01`): presence, not `null`, decides the operation.
 *
 * The previous version read both sides as
 * `paths.has(path) ? paths.get(path) : null`, which made "the path does not
 * exist" and "the value is null" the same thing. `{}` -> `{field: null}` and
 * `{field: null}` -> `{}` therefore produced no entry at all: the log could not
 * say that a field was explicitly cleared or physically removed, which for
 * config, SLA, routing and ticket form data is the difference that matters.
 *
 * `flattenJsonPaths` only emits existing paths, so the map is the presence
 * record: a path in `after` but not in `before` is an `add`, the reverse is a
 * `remove`, and only a genuine value change on both sides is a `replace`.
 */
export function buildDeterministicDiff(
  before: JsonValue,
  after: JsonValue,
): readonly ChangeLogDiffEntry[] {
  const beforePaths = flattenJsonPaths(canonicalizeJson(before));
  const afterPaths = flattenJsonPaths(canonicalizeJson(after));
  const paths = [
    ...new Set([...beforePaths.keys(), ...afterPaths.keys()]),
  ].sort((left, right) => left.localeCompare(right));
  return paths.flatMap((path) => diffPath(path, beforePaths, afterPaths));
}

function diffPath(
  path: string,
  beforePaths: ReadonlyMap<string, JsonValue>,
  afterPaths: ReadonlyMap<string, JsonValue>,
): readonly ChangeLogDiffEntry[] {
  const existedBefore = beforePaths.has(path);
  const existsAfter = afterPaths.has(path);
  if (!existedBefore) {
    return existsAfter
      ? [{ op: 'add', path, after: afterPaths.get(path) as JsonValue }]
      : [];
  }
  const previous = beforePaths.get(path) as JsonValue;
  if (!existsAfter) {
    return [{ op: 'remove', path, before: previous }];
  }
  const next = afterPaths.get(path) as JsonValue;
  return jsonEquals(previous, next)
    ? []
    : [{ op: 'replace', path, before: previous, after: next }];
}

function jsonEquals(left: JsonValue, right: JsonValue): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
