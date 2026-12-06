import { buildDeterministicDiff } from './build-deterministic-diff';

/*
 * W3.70 (`BA-clog-06`).
 *
 * These are the cases the audit named: a dot path without escaping collides with
 * a literal dotted key, and a numeric object key collides with an array index.
 * Both used to write the *same* `path`, and the diff was flattened into a map
 * keyed by that path — so one of the two changes overwrote the other and the
 * stored row described a mutation nobody performed.
 *
 * The proof is not "the string looks different": it is that two changes reach the
 * row as two entries, each with the value it belongs to.
 */
describe('buildDeterministicDiff — path collisions (W3.70)', () => {
  it('keeps a dotted key and a nested path apart in one diff', () => {
    // The old diff produced `a.b` twice: the add of the flat key and the add of
    // the nested leaf collapsed into one entry.
    const changes = buildDeterministicDiff({}, { 'a.b': 1, a: { b: 2 } });

    expect(changes).toEqual([
      // `a` did not exist, so it arrives whole (`W3.18`); the flat key is a
      // different location and keeps its own row.
      { op: 'add', path: '/a', after: { b: 2 } },
      { op: 'add', path: '/a.b', after: 1 },
    ]);
  });

  it('keeps the two apart when they change in opposite directions', () => {
    const changes = buildDeterministicDiff({ 'a.b': 1 }, { a: { b: 1 } });

    expect(changes).toEqual([
      { op: 'add', path: '/a', after: { b: 1 } },
      { op: 'remove', path: '/a.b', before: 1 },
    ]);
  });

  it('escapes a slash inside a key instead of naming a deeper location', () => {
    expect(buildDeterministicDiff({}, { 'a/b': 1, a: { b: 2 } })).toEqual([
      { op: 'add', path: '/a', after: { b: 2 } },
      { op: 'add', path: '/a~1b', after: 1 },
    ]);
  });

  it('escapes a tilde inside a key so the escape itself is reversible', () => {
    expect(buildDeterministicDiff({}, { 'a~b': 1 })).toEqual([
      { op: 'add', path: '/a~0b', after: 1 },
    ]);
    // `~1` written by hand is the literal two characters, not a slash.
    expect(buildDeterministicDiff({}, { 'a~1b': 1 })).toEqual([
      { op: 'add', path: '/a~01b', after: 1 },
    ]);
  });

  it('names a numeric object key by its token, and no longer by a position that is not one', () => {
    // `0` is one token in both cases, which is what RFC 6901 prescribes; what
    // matters is that a document cannot be both an array and an object at the
    // same location, so the two never meet inside one diff.
    //
    // W3.71 (`BA-clog-07`): the array half stopped naming positions at all. An
    // element is not identified by its index — an insert or a reorder moves every
    // element behind it — so a changed list is one `replace` of the list. The
    // numeric object key still gets `/0/id`, because there the key *is* identity.
    expect(buildDeterministicDiff([{ id: 'a' }], [{ id: 'b' }])).toEqual([
      { op: 'replace', path: '', before: [{ id: 'a' }], after: [{ id: 'b' }] },
    ]);
    expect(buildDeterministicDiff({ '0': { id: 'a' } }, { '0': { id: 'b' } })).toEqual([
      { op: 'replace', path: '/0/id', before: 'a', after: 'b' },
    ]);
  });

  it('replaces a container that changed kind instead of pairing index and key', () => {
    // The one place index and key could look like siblings: an array replaced by
    // an object at the same path. `W3.18` makes that a single replacement of the
    // container, so no entry can be read as either.
    expect(buildDeterministicDiff({ items: [1, 2] }, { items: { '0': 1, '1': 2 } })).toEqual([
      {
        op: 'replace',
        path: '/items',
        before: [1, 2],
        after: { '0': 1, '1': 2 },
      },
    ]);
  });

  it('keeps an empty-string key addressable', () => {
    expect(buildDeterministicDiff({}, { '': 1 })).toEqual([
      { op: 'add', path: '/', after: 1 },
    ]);
    // ... and the root is still the empty pointer, never `/`.
    expect(buildDeterministicDiff({}, [])).toEqual([
      { op: 'replace', path: '', before: {}, after: [] },
    ]);
  });

  it('orders pointer paths deterministically', () => {
    const changes = buildDeterministicDiff(
      { b: 1, a: { 'x.y': 1 } },
      { b: 2, a: { 'x.y': 3 }, 'a.x': 4 },
    );

    expect(changes.map((entry) => entry.path)).toEqual(['/a.x', '/a/x.y', '/b']);
  });
});
