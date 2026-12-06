import { buildDeterministicDiff } from './build-deterministic-diff';

/*
  W3.18 (`BA-clog-02`). The flatten-based diff emitted primitive leaves only, so
  an empty object or array had no path and the diff for a container change was
  empty — or described just the primitive half of a replacement.
*/
describe('buildDeterministicDiff — containers have paths (W3.18)', () => {
  it('records an empty object that appeared', () => {
    expect(buildDeterministicDiff({}, { field: {} })).toEqual([
      { op: 'add', path: '/field', after: {} },
    ]);
  });

  it('records an empty array that disappeared', () => {
    expect(buildDeterministicDiff({ field: [] }, {})).toEqual([
      { op: 'remove', path: '/field', before: [] },
    ]);
  });

  it('records the root swap between an empty object and an empty array', () => {
    expect(buildDeterministicDiff({}, [])).toEqual([
      { op: 'replace', path: '', before: {}, after: [] },
    ]);
    expect(buildDeterministicDiff([], {})).toEqual([
      { op: 'replace', path: '', before: [], after: {} },
    ]);
  });

  it('describes a primitive replaced by an empty container as one replacement', () => {
    expect(buildDeterministicDiff({ field: 1 }, { field: {} })).toEqual([
      { op: 'replace', path: '/field', before: 1, after: {} },
    ]);
    expect(buildDeterministicDiff({ field: [] }, { field: 'x' })).toEqual([
      { op: 'replace', path: '/field', before: [], after: 'x' },
    ]);
  });

  it('replaces an object with an array as a whole instead of mixing child paths', () => {
    expect(buildDeterministicDiff({ field: { a: 1 } }, { field: [1] })).toEqual([
      { op: 'replace', path: '/field', before: { a: 1 }, after: [1] },
    ]);
  });

  it('empties a container through its children, not by re-adding the container', () => {
    expect(buildDeterministicDiff({ field: { a: 1 } }, { field: {} })).toEqual([
      { op: 'remove', path: '/field/a', before: 1 },
    ]);
    expect(buildDeterministicDiff({ field: {} }, { field: { a: 1 } })).toEqual([
      { op: 'add', path: '/field/a', after: 1 },
    ]);
  });

  it('removes an absent subtree as one entry carrying its container value', () => {
    expect(buildDeterministicDiff({ a: { b: {} } }, {})).toEqual([
      { op: 'remove', path: '/a', before: { b: {} } },
    ]);
  });

  it('records a list that gained an empty container as one replacement of the list', () => {
    // W3.71 (`BA-clog-07`): the array used to be descended by position, which
    // named `/a/0`. An index is not an identity — the same change written as one
    // replacement of the list says what happened without asserting that the
    // element at position 0 existed before.
    expect(buildDeterministicDiff({ a: [] }, { a: [{}] })).toEqual([
      { op: 'replace', path: '/a', before: [], after: [{}] },
    ]);
  });

  it('stays silent when both sides are the same empty container', () => {
    expect(buildDeterministicDiff({}, {})).toEqual([]);
    expect(buildDeterministicDiff([], [])).toEqual([]);
    expect(buildDeterministicDiff({ a: {} }, { a: {} })).toEqual([]);
    expect(buildDeterministicDiff({ a: [] }, { a: [] })).toEqual([]);
  });

  it('gives a root primitive a path, which it never had', () => {
    expect(buildDeterministicDiff(5, 6)).toEqual([
      { op: 'replace', path: '', before: 5, after: 6 },
    ]);
    expect(buildDeterministicDiff(null, {})).toEqual([
      { op: 'replace', path: '', before: null, after: {} },
    ]);
  });
});
