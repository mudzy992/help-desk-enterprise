/**
 * W3.70 (`BA-clog-06`): one path language for every change-log diff.
 *
 * Until this package a path was built by joining keys with a dot. That is
 * ambiguous the moment a key contains a dot: the object `{ "a.b": 1 }` and the
 * nested `{ a: { b: 1 } }` both produced `a.b`, and because the diff was a map
 * keyed by path, the two changes could be merged into one row — an audit trail
 * that reports a change nobody made and loses one that was made. Keys with dots
 * are not exotic here: dynamic form data and configuration JSON both keep
 * namespaced keys.
 *
 * The path is now an RFC 6901 JSON Pointer:
 *
 * - the empty string is the root of the value (`W3.18` already used it);
 * - every token is prefixed by `/`;
 * - a literal `~` is written `~0` and a literal `/` is written `~1`, so the
 *   pointer is reversible and `a.b` (one key) stays distinct from `a/b` (two).
 *
 * `0` at a position is the same token for an array index and for an object key
 * named `0`; the pointer resolves against the document, and a document cannot be
 * both an array and an object at one position, so two sibling changes can never
 * share a path. A whole container that changes kind is one `replace` of the
 * container (`W3.18`), never a pair of entries at the same token.
 *
 * Rows written before this package keep their dot paths. They are recognised by
 * the missing leading `/` and are still read and displayed; the ambiguity inside
 * them cannot be undone, and inventing escaped tokens would claim more than the
 * data knows.
 */
export const changeLogRootPath = '';

const unescapedTokenPattern = /^(?:[^~/]|~[01])*$/u;

export function escapeChangeLogPathToken(token: string): string {
  // `~` first: escaping `/` to `~1` and then `~` to `~0` would corrupt it.
  return token.replace(/~/gu, '~0').replace(/\//gu, '~1');
}

export function unescapeChangeLogPathToken(token: string): string {
  // `~0` last for the same reason in reverse: `~01` is the literal `~1`.
  return token.replace(/~1/gu, '/').replace(/~0/gu, '~');
}

export function changeLogPathFromTokens(tokens: readonly string[]): string {
  return tokens.reduce(joinChangeLogPath, changeLogRootPath);
}

/** Appends one token to a pointer; `''` is the root, so the first token adds `/`. */
export function joinChangeLogPath(prefix: string, token: string): string {
  return `${prefix}/${escapeChangeLogPathToken(token)}`;
}

/**
 * A pointer path, as opposed to a legacy dot path. The root counts as a pointer:
 * it has always meant "the whole value".
 */
export function isJsonPointerChangeLogPath(path: string): boolean {
  return path === '' || path.startsWith('/');
}

/**
 * Tokens of a path, whichever language wrote it. A legacy dot path is split on
 * dots exactly as the old readers did, so old rows keep rendering.
 */
export function readChangeLogPathTokens(path: string): readonly string[] {
  if (path === '') {
    return [];
  }
  if (!path.startsWith('/')) {
    return path.split('.');
  }
  return path.slice(1).split('/').map(unescapeChangeLogPathToken);
}

/**
 * Whether a persisted path is well formed: a pointer with valid escapes, or a
 * legacy dot path (whose separators were never escapable, so it cannot be
 * validated beyond being a string).
 */
export function isValidChangeLogPath(path: string): boolean {
  if (!isJsonPointerChangeLogPath(path)) {
    return path.length > 0;
  }
  if (path === '') {
    return true;
  }
  return path
    .slice(1)
    .split('/')
    .every((token) => unescapedTokenPattern.test(token));
}

/**
 * The last token of a path — the key or index the operation addresses. Redaction
 * decides by it, so it must be the literal key, never a fragment of it.
 */
export function readChangeLogPathLeaf(path: string): string {
  const tokens = readChangeLogPathTokens(path);
  return tokens[tokens.length - 1] ?? '';
}
