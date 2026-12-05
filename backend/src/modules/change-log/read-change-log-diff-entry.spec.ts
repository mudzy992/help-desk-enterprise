import {
  readChangeLogDiffEntries,
  readChangeLogDiffEntry,
} from './read-change-log-diff-entry';

/*
  W3.17 (`BA-clog-01`). Rows written before the op model hold `{path, before,
  after}` with `null` meaning both "missing" and "null". The reader refuses to
  invent the distinction (legacy rows are `replace`) but enforces it for rows
  that do carry `op`, so a malformed `add` cannot resurface a phantom `before`.
*/
describe('readChangeLogDiffEntry (W3.17)', () => {
  it('reads each op with only the side it is allowed to have', () => {
    expect(readChangeLogDiffEntry({ op: 'add', path: '/a', after: null })).toEqual({
      op: 'add',
      path: '/a',
      after: null,
    });
    expect(readChangeLogDiffEntry({ op: 'remove', path: '/a', before: null })).toEqual({
      op: 'remove',
      path: '/a',
      before: null,
    });
    expect(
      readChangeLogDiffEntry({ op: 'replace', path: '/a', before: null, after: 1 }),
    ).toEqual({ op: 'replace', path: '/a', before: null, after: 1 });
  });

  it('reads a legacy entry as replace instead of guessing which side was missing', () => {
    expect(readChangeLogDiffEntry({ path: '/a', before: null, after: 1 })).toEqual({
      op: 'replace',
      path: '/a',
      before: null,
      after: 1,
    });
    expect(readChangeLogDiffEntry({ path: '/a', before: 1, after: null })).toEqual({
      op: 'replace',
      path: '/a',
      before: 1,
      after: null,
    });
  });

  it('drops entries that cannot describe a change', () => {
    expect(readChangeLogDiffEntry(null)).toBeNull();
    expect(readChangeLogDiffEntry('a')).toBeNull();
    expect(readChangeLogDiffEntry([])).toBeNull();
    expect(readChangeLogDiffEntry({ op: 'add', path: '/a' })).toBeNull();
    expect(readChangeLogDiffEntry({ op: 'remove', path: '/a' })).toBeNull();
    expect(readChangeLogDiffEntry({ op: 'replace', path: '/a', before: 1 })).toBeNull();
    expect(readChangeLogDiffEntry({ op: 'move', path: '/a', after: 1 })).toBeNull();
    expect(readChangeLogDiffEntry({ op: 'add', after: 1 })).toBeNull();
    expect(readChangeLogDiffEntry({ op: 'add', path: 7, after: 1 })).toBeNull();
    expect(readChangeLogDiffEntry({ path: '/a', before: 1 })).toBeNull();
  });

  it('keeps the empty path as the root of the value (W3.18)', () => {
    expect(readChangeLogDiffEntry({ op: 'replace', path: '', before: [], after: {} })).toEqual({
      op: 'replace',
      path: '',
      before: [],
      after: {},
    });
  });

  it('treats an unreadable payload as no changes rather than throwing', () => {
    expect(readChangeLogDiffEntries(undefined)).toEqual([]);
    expect(readChangeLogDiffEntries({})).toEqual([]);
    expect(
      readChangeLogDiffEntries([
        { op: 'add', path: '/a', after: null },
        { op: 'move', path: '/b', after: 2 },
        { path: '/c', before: 1, after: 2 },
      ]),
    ).toEqual([
      { op: 'add', path: '/a', after: null },
      { op: 'replace', path: '/c', before: 1, after: 2 },
    ]);
  });

  /*
    W3.70 (`BA-clog-06`): a path is a JSON Pointer now, so it has a shape that can
    be wrong. A corrupted escape names no location at all; keeping the row would
    make the reader render a value that cannot exist.
  */
  it('drops an entry whose pointer cannot name a location', () => {
    expect(readChangeLogDiffEntry({ op: 'add', path: '/a~2b', after: 1 })).toBeNull();
    expect(readChangeLogDiffEntry({ op: 'add', path: '/a~', after: 1 })).toBeNull();
  });

  it('keeps a correctly escaped pointer and a legacy dot path', () => {
    expect(readChangeLogDiffEntry({ op: 'add', path: '/a~1b', after: 1 })).toEqual({
      op: 'add',
      path: '/a~1b',
      after: 1,
    });
    expect(readChangeLogDiffEntry({ op: 'remove', path: 'a.b', before: 1 })).toEqual({
      op: 'remove',
      path: 'a.b',
      before: 1,
    });
  });

  it('keeps the empty pointer, which is the root of the value', () => {
    expect(readChangeLogDiffEntry({ op: 'replace', path: '', before: {}, after: [] })).toEqual({
      op: 'replace',
      path: '',
      before: {},
      after: [],
    });
  });
});
