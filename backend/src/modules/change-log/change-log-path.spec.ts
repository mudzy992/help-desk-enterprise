import {
  changeLogPathFromTokens,
  changeLogRootPath,
  escapeChangeLogPathToken,
  isJsonPointerChangeLogPath,
  isValidChangeLogPath,
  joinChangeLogPath,
  readChangeLogPathLeaf,
  readChangeLogPathTokens,
  unescapeChangeLogPathToken,
} from './change-log-path';

/*
 * W3.70 (`BA-clog-06`). Until this package a path was keys joined by dots, so
 * `{"a.b": 1}` and `{a: {b: 1}}` were the same path and the diff — a map keyed
 * by path — could merge two changes into one row. The tests below pin the
 * language itself: escaping, reversibility, legacy detection and the one thing
 * that must not happen, accepting a corrupted pointer.
 */

describe('change-log path language (W3.70)', () => {
  it('roots at the empty pointer', () => {
    expect(changeLogRootPath).toBe('');
    expect(readChangeLogPathTokens('')).toEqual([]);
    expect(changeLogPathFromTokens([])).toBe('');
    expect(isValidChangeLogPath('')).toBe(true);
  });

  it('prefixes every token with a slash', () => {
    expect(joinChangeLogPath('', 'settings')).toBe('/settings');
    expect(joinChangeLogPath('/settings', 'private.auth.mode')).toBe(
      '/settings/private.auth.mode',
    );
    expect(changeLogPathFromTokens(['items', '0', 'name'])).toBe('/items/0/name');
  });

  it('escapes the two characters the separator uses', () => {
    // RFC 6901: `~` -> `~0` first, then `/` -> `~1`.
    expect(escapeChangeLogPathToken('a/b')).toBe('a~1b');
    expect(escapeChangeLogPathToken('a~b')).toBe('a~0b');
    expect(escapeChangeLogPathToken('a~1b')).toBe('a~01b');
    expect(escapeChangeLogPathToken('a.b')).toBe('a.b');
    expect(escapeChangeLogPathToken('')).toBe('');
  });

  it('unescapes in the order that keeps ~1 and ~0 apart', () => {
    expect(unescapeChangeLogPathToken('a~1b')).toBe('a/b');
    expect(unescapeChangeLogPathToken('a~0b')).toBe('a~b');
    expect(unescapeChangeLogPathToken('a~01b')).toBe('a~1b');
  });

  it('round-trips every token, including the separator characters', () => {
    for (const token of ['a', 'a.b', 'a/b', 'a~b', '0', '', '~1', '->', 'ß/ä~ö']) {
      const path = changeLogPathFromTokens(['root', token]);
      expect(readChangeLogPathTokens(path)).toEqual(['root', token]);
    }
  });

  it('keeps a dotted key apart from a nested path', () => {
    // The collision this package removes: one key named `a.b` versus `a` -> `b`.
    const dottedKey = changeLogPathFromTokens(['a.b']);
    const nested = changeLogPathFromTokens(['a', 'b']);
    expect(dottedKey).toBe('/a.b');
    expect(nested).toBe('/a/b');
    expect(dottedKey).not.toBe(nested);
    expect(readChangeLogPathTokens(dottedKey)).toEqual(['a.b']);
    expect(readChangeLogPathTokens(nested)).toEqual(['a', 'b']);
  });

  it('keeps a slash inside a key from becoming a deeper location', () => {
    expect(changeLogPathFromTokens(['a/b'])).toBe('/a~1b');
    expect(readChangeLogPathTokens('/a~1b')).toEqual(['a/b']);
    expect(readChangeLogPathTokens('/a/b')).toEqual(['a', 'b']);
  });

  it('recognises a pointer by its leading slash and treats the rest as legacy', () => {
    expect(isJsonPointerChangeLogPath('')).toBe(true);
    expect(isJsonPointerChangeLogPath('/a')).toBe(true);
    expect(isJsonPointerChangeLogPath('a.b')).toBe(false);
    // A legacy dot path is read exactly as the old readers split it.
    expect(readChangeLogPathTokens('integration.settings.apiKey')).toEqual([
      'integration',
      'settings',
      'apiKey',
    ]);
  });

  it('rejects a pointer whose escapes are not RFC 6901', () => {
    for (const path of ['/a~2b', '/a~', '/~', '/a/~x']) {
      expect(isValidChangeLogPath(path)).toBe(false);
    }
    for (const path of ['/a~0b', '/a~1b', '/', '/a.b', '/items/0', '']) {
      expect(isValidChangeLogPath(path)).toBe(true);
    }
  });

  it('accepts a legacy path without trying to validate its separators', () => {
    // Legacy rows were written before escaping existed; refusing them would hide
    // history that is merely ambiguous, not corrupt.
    expect(isValidChangeLogPath('a.b')).toBe(true);
    expect(isValidChangeLogPath('a b/c')).toBe(true);
  });

  it('names the leaf token redaction decides by', () => {
    expect(readChangeLogPathLeaf('/integration/settings/apiKey')).toBe('apiKey');
    expect(readChangeLogPathLeaf('/token.value')).toBe('token.value');
    expect(readChangeLogPathLeaf('/a~1b')).toBe('a/b');
    expect(readChangeLogPathLeaf('')).toBe('');
  });
});
