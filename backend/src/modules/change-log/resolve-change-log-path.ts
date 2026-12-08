import { readChangeLogPathTokens } from './change-log-path';
import type { JsonValue } from './change-log.types';

/**
 * W3.77 (`BA-clog-13`): the value at a path, or nothing.
 *
 * A compact change entry stores `{ op, path }`; the two sides live in the row's
 * snapshots. Resolving the pointer is what puts the value back, so the reader
 * must be exact about *absent*: an object without the key, an array index past
 * the end, a token into a primitive, or a path that is not a pointer at all are
 * all "there is no value here" — never `null`, which is a value.
 *
 * `ok: false` means the path does not resolve, and the caller drops the entry
 * rather than rendering a change it cannot substantiate.
 */
export type ChangeLogPathResolution =
  | { readonly ok: true; readonly value: JsonValue }
  | { readonly ok: false };

export const unresolvedChangeLogPath: ChangeLogPathResolution = { ok: false };

export function resolveChangeLogPathValue(
  root: JsonValue,
  path: string,
): ChangeLogPathResolution {
  /*
    Only pointers resolve. A legacy dot path may be ambiguous (`a.b` is both one
    key and two), so a compact row — which only this build writes, and only with
    pointers — that carries one is not a value this reader can find.
  */
  if (path !== '' && !path.startsWith('/')) {
    return unresolvedChangeLogPath;
  }
  let current: JsonValue = root;
  for (const token of readChangeLogPathTokens(path)) {
    if (Array.isArray(current)) {
      // An index, and only the canonical spelling of one: `/01` is not `/1`.
      if (!/^(?:0|[1-9][0-9]*)$/u.test(token)) {
        return unresolvedChangeLogPath;
      }
      const index = Number(token);
      if (index >= current.length) {
        return unresolvedChangeLogPath;
      }
      current = current[index] as JsonValue;
      continue;
    }
    if (current === null || typeof current !== 'object') {
      return unresolvedChangeLogPath;
    }
    const record = current as { readonly [key: string]: JsonValue };
    if (!Object.prototype.hasOwnProperty.call(record, token)) {
      return unresolvedChangeLogPath;
    }
    current = record[token] as JsonValue;
  }
  return { ok: true, value: current };
}
