import { buildDeterministicDiff } from './build-deterministic-diff';

/*
  W3.17 (`BA-clog-01`). The old diff read both sides as
  `paths.has(path) ? value : null`, so every case below either produced no entry
  or produced a `replace` that claimed a `null` value where the path was simply
  absent. Each test pins one of those cases to an operation.
*/
describe('buildDeterministicDiff — missing is not null (W3.17)', () => {
  it('records a null that was added where nothing existed', () => {
    expect(buildDeterministicDiff({}, { field: null })).toEqual([
      { op: 'add', path: '/field', after: null },
    ]);
  });

  it('records a null that was removed, not a change to null', () => {
    expect(buildDeterministicDiff({ field: null }, {})).toEqual([
      { op: 'remove', path: '/field', before: null },
    ]);
  });

  it('keeps the two directions apart in nested objects', () => {
    expect(buildDeterministicDiff({ a: { b: null } }, { a: {} })).toEqual([
      { op: 'remove', path: '/a/b', before: null },
    ]);
    expect(buildDeterministicDiff({ a: {} }, { a: { b: null } })).toEqual([
      { op: 'add', path: '/a/b', after: null },
    ]);
  });

  it('still reports a genuine null-to-value replacement as replace', () => {
    expect(buildDeterministicDiff({ field: null }, { field: 'set' })).toEqual([
      { op: 'replace', path: '/field', before: null, after: 'set' },
    ]);
    expect(buildDeterministicDiff({ field: 'set' }, { field: null })).toEqual([
      { op: 'replace', path: '/field', before: 'set', after: null },
    ]);
  });

  it('does not emit anything when both sides have the same null', () => {
    expect(buildDeterministicDiff({ field: null }, { field: null })).toEqual([]);
  });

  it('omits the side that does not exist instead of writing null there', () => {
    const [added] = buildDeterministicDiff({}, { field: 'x' });
    const [removed] = buildDeterministicDiff({ field: 'x' }, {});
    expect(added).toEqual({ op: 'add', path: '/field', after: 'x' });
    expect(Object.keys(added)).not.toContain('before');
    expect(removed).toEqual({ op: 'remove', path: '/field', before: 'x' });
    expect(Object.keys(removed)).not.toContain('after');
  });

  it('orders mixed operations by path so the payload stays deterministic', () => {
    expect(
      buildDeterministicDiff(
        { a: null, b: 'old', c: 1 },
        { b: 'new', c: null, d: null },
      ),
    ).toEqual([
      { op: 'remove', path: '/a', before: null },
      { op: 'replace', path: '/b', before: 'old', after: 'new' },
      { op: 'replace', path: '/c', before: 1, after: null },
      { op: 'add', path: '/d', after: null },
    ]);
  });
});
