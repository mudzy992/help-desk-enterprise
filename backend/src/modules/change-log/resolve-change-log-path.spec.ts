import { resolveChangeLogPathValue } from './resolve-change-log-path';
import type { JsonValue } from './change-log.types';

/*
  W3.77 (`BA-clog-13`): a compact change entry says *where* the value is, so the
  reader has to find it. These tests pin the difference between "not there" and
  "there, and it is null" — an entry resolved to the wrong one shows a change
  nobody made.
*/

const document: JsonValue = {
  status: 'open',
  description: null,
  tags: ['a', 'b'],
  'a/b': 1,
  'a.b': 2,
  nested: { list: [{ name: 'x' }] },
};

function resolve(path: string) {
  return resolveChangeLogPathValue(document, path);
}

describe('change log path resolution (W3.77)', () => {
  it('finds a scalar, and the root', () => {
    expect(resolve('/status')).toEqual({ ok: true, value: 'open' });
    // The root path is the whole value, not a missing key.
    expect(resolve('')).toEqual({ ok: true, value: document });
  });

  it('keeps "absent" apart from "null"', () => {
    expect(resolve('/description')).toEqual({ ok: true, value: null });
    expect(resolve('/missing')).toEqual({ ok: false });
  });

  it('walks arrays by canonical index only', () => {
    expect(resolve('/tags/1')).toEqual({ ok: true, value: 'b' });
    expect(resolve('/tags/2')).toEqual({ ok: false });
    expect(resolve('/tags/-')).toEqual({ ok: false });
    expect(resolve('/tags/01')).toEqual({ ok: false });
    expect(resolve('/nested/list/0/name')).toEqual({ ok: true, value: 'x' });
  });

  it('unescapes pointer tokens, so a key keeps its identity', () => {
    expect(resolve('/a~1b')).toEqual({ ok: true, value: 1 });
    expect(resolve('/a.b')).toEqual({ ok: true, value: 2 });
  });

  it('refuses a legacy dot path instead of guessing which key it meant', () => {
    // `a.b` as a dot path could be the key `a.b` or `a` -> `b`; only a pointer
    // says which, and compact rows are pointers by construction.
    expect(resolveChangeLogPathValue({ a: { b: 1 }, 'a.b': 2 }, 'a.b')).toEqual({ ok: false });
  });

  it('does not walk into a primitive', () => {
    expect(resolve('/status/length')).toEqual({ ok: false });
    expect(resolveChangeLogPathValue({ a: 1 }, '/a/b/c')).toEqual({ ok: false });
  });
});
