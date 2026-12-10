import { canonicalizeJson, canonicalizeJsonStable } from './canonicalize-json';
import {
  compareCanonicalJsonStrings,
  sortCanonicalJsonStrings,
} from './canonical-json-order';
import { buildDeterministicDiff } from './build-deterministic-diff';
import { changeLogHashVersions, computeChangeLogDiffDigest } from './compute-change-log-hash';
import type { JsonValue } from './change-log.types';

/*
  W3.81 (`BA-clog-17`): the canonical order must be a decision, not a property of the
  runtime.

  These tests pin three things that `localeCompare` could not promise:

  1. the order is **code point** order, which is also UTF-8 byte order;
  2. it is a **total order** — `0` means "the same string", never "these sort together";
  3. nothing in the canonical path consults ICU: the tests monkey-patch
     `String.prototype.localeCompare` to throw and the canonical byte string, the diff
     order and the v4 digest still come out.
*/
describe('canonical JSON order (W3.81)', () => {
  it('orders by code point, not by UTF-16 code unit', () => {
    // U+10000 starts with the surrogate D800, so UTF-16 comparison (`<`) puts it
    // BEFORE U+FFFD (FFFD). Code points — and UTF-8 bytes — put it after. RFC 8785
    // sorts by UTF-16 and would disagree with the digest here; that is deliberate.
    const astral = '\u{10000}';
    const replacement = '\ufffd';
    expect(astral < replacement).toBe(true);
    expect(compareCanonicalJsonStrings(astral, replacement)).toBe(1);
  });

  it('agrees with UTF-8 byte order for every pair in a matrix', () => {
    const values = [
      '',
      'a',
      'A',
      'Z',
      'z',
      '0',
      '_',
      '-',
      'a-b',
      'ab',
      'é',
      'e',
      'ß',
      'ss',
      '\u00e9',
      '\u{1f600}',
      '\ufffd',
      '\u{10000}',
      'Amra',
      'amra',
      'žena',
      'École',
      'ключ',
      'ключ\u0301',
    ];
    for (const left of values) {
      for (const right of values) {
        const expected = Math.sign(
          Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8')),
        );
        expect(compareCanonicalJsonStrings(left, right)).toBe(expected);
      }
    }
  });

  it('is a total order: 0 only for the same string', () => {
    expect(compareCanonicalJsonStrings('a', 'a')).toBe(0);
    expect(compareCanonicalJsonStrings('a', 'A')).not.toBe(0);
    expect(compareCanonicalJsonStrings('ab', 'a-b')).not.toBe(0);
    expect(compareCanonicalJsonStrings('é', 'e\u0301')).not.toBe(0);
    expect(compareCanonicalJsonStrings('', 'a')).toBe(-1);
    expect(compareCanonicalJsonStrings('a', '')).toBe(1);
  });

  it('is antisymmetric and transitive over the matrix', () => {
    const values = ['A', 'a', 'Z', 'a-b', 'ab', 'b', 'é', 'e', '\u{10000}', '\ufffd'];
    for (const left of values) {
      for (const right of values) {
        const forward = Math.sign(compareCanonicalJsonStrings(left, right));
        const backward = Math.sign(compareCanonicalJsonStrings(right, left));
        expect(backward).toBe(forward === 0 ? 0 : -forward);
      }
    }
    const sorted = sortCanonicalJsonStrings(values);
    for (let index = 1; index < sorted.length; index += 1) {
      expect(compareCanonicalJsonStrings(sorted[index - 1] as string, sorted[index] as string)).toBeLessThanOrEqual(0);
    }
  });

  it('sorts a copy, not the caller\u2019s array', () => {
    const input = ['b', 'a'];
    expect(sortCanonicalJsonStrings(input)).toEqual(['a', 'b']);
    expect(input).toEqual(['b', 'a']);
  });
});

describe('canonicalizeJsonStable (W3.81)', () => {
  it('sorts keys by code point at every level, keeping array order', () => {
    const stable = canonicalizeJsonStable({
      Z: 1,
      a: [{ b: 2, A: 1 }, 'x'],
      'a-b': 3,
      ab: 4,
    } as never);
    expect(Object.keys(stable as object)).toEqual(['Z', 'a', 'a-b', 'ab']);
    expect(Object.keys((stable as Record<string, never>)['a'][0])).toEqual(['A', 'b']);
  });

  it('differs from the frozen v1–v3 canonicalization exactly where collation does', () => {
    const value = { Z: 1, a: 2 } as never;
    expect(Object.keys(canonicalizeJson(value) as object)).toEqual(['a', 'Z']);
    expect(Object.keys(canonicalizeJsonStable(value) as object)).toEqual(['Z', 'a']);
  });

  it('produces the same bytes for the same data written in a different key order', () => {
    const left = canonicalizeJsonStable({ b: 1, a: { d: 2, c: 3 } } as never);
    const right = canonicalizeJsonStable({ a: { c: 3, d: 2 }, b: 1 } as never);
    expect(JSON.stringify(left)).toBe(JSON.stringify(right));
  });

  it('never calls the collator, even when the runtime\u2019s is broken', () => {
    const original = String.prototype.localeCompare;
    String.prototype.localeCompare = function broken(): never {
      throw new Error('canonical order must not consult ICU');
    } as never;
    try {
      const stable = canonicalizeJsonStable({ Z: 1, a: 2, 'é': 3 } as never);
      expect(JSON.stringify(stable)).toBe('{"Z":1,"a":2,"é":3}');
      const diff = buildDeterministicDiff(
        { Z: 1, a: { 'é': 2 } } as never,
        { Z: 2, a: { 'é': 2 } } as never,
      );
      expect(diff.map((entry) => entry.path)).toEqual(['/Z']);
      const digest = computeChangeLogDiffDigest({ Z: 1, a: 2 } as never, changeLogHashVersions.v4);
      expect(digest).toMatch(/^[0-9a-f]{64}$/u);
    } finally {
      String.prototype.localeCompare = original;
    }
  });
});

describe('the diff order is code point order (W3.81)', () => {
  it('lists changes by path, not by collation', () => {
    const diff = buildDeterministicDiff(
      { Z: 1, a: 2, 'a-b': 3 } as unknown as JsonValue,
      { Z: 9, a: 8, 'a-b': 7 } as unknown as JsonValue,
    );
    // Collation would put `/a` before `/Z`; code points put `Z` (90) first.
    expect(diff.map((entry) => entry.path)).toEqual(['/Z', '/a', '/a-b']);
  });
});
