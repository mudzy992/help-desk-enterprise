import { buildDeterministicDiff } from './build-deterministic-diff';
import type { JsonValue } from './change-log.types';

/*
 * W3.71 (`BA-clog-07`): an array is one value.
 *
 * The positional diff descended into arrays by index, so it described list edits
 * as a series of per-position `replace` entries. None of those entries is a fact:
 * after an insert at the front, position 1 of the old document and position 1 of
 * the new one are different elements; after a reorder, every position "changed"
 * although no element did; after a delete, the last position simply vanished.
 * For an audit trail that is worse than coarse — it is wrong, and it is wrong in
 * a way a reader cannot detect, because every entry looks like a normal change.
 *
 * The alternative considered and rejected: keyed collection semantics
 * (`/rules/<id>`), which would name elements by identity instead of position.
 * It was rejected because (1) a keyed path is not an RFC 6901 pointer into an
 * array, so it would reintroduce a second path language exactly where W3.70
 * removed one; (2) it needs an identity key per collection, i.e. a registry that
 * every producer of a change-log row must agree on, and a list of primitives has
 * no identity at all; (3) the op model has no `move` (W3.17/W3.19 allow only
 * `add`, `remove`, `replace`), so a reorder still has no truthful expression.
 *
 * These tests pin the replacement rule and its edges.
 */
describe('buildDeterministicDiff — arrays are values (W3.71)', () => {
  it('describes an insert in the middle as one replacement, not a shift of every element', () => {
    const before = { tags: ['a', 'c'] };
    const after = { tags: ['a', 'b', 'c'] };

    expect(buildDeterministicDiff(before, after)).toEqual([
      { op: 'replace', path: '/tags', before: ['a', 'c'], after: ['a', 'b', 'c'] },
    ]);
  });

  it('describes a reorder of equal-length lists as one replacement', () => {
    // The positional diff named both positions as changed: `replace /0` and
    // `replace /1` — two rows for one move, and both claim a value was replaced
    // by another at a location that never held anything else.
    expect(buildDeterministicDiff({ steps: ['validate', 'shadow'] }, { steps: ['shadow', 'validate'] })).toEqual([
      {
        op: 'replace',
        path: '/steps',
        before: ['validate', 'shadow'],
        after: ['shadow', 'validate'],
      },
    ]);
  });

  it('describes a removal as one replacement instead of a phantom change at the tail', () => {
    expect(buildDeterministicDiff({ ids: [1, 2, 3] }, { ids: [1, 3] })).toEqual([
      { op: 'replace', path: '/ids', before: [1, 2, 3], after: [1, 3] },
    ]);
  });

  it('describes an append as one replacement of the list', () => {
    expect(buildDeterministicDiff({ ids: [1] }, { ids: [1, 2] })).toEqual([
      { op: 'replace', path: '/ids', before: [1], after: [1, 2] },
    ]);
  });

  it('stays silent when the lists are equal, including lists of objects', () => {
    expect(buildDeterministicDiff({ ids: [1, 2] }, { ids: [1, 2] })).toEqual([]);
    expect(
      buildDeterministicDiff(
        { rules: [{ id: 'r1', group: 'it' }] },
        { rules: [{ group: 'it', id: 'r1' }] },
      ),
    ).toEqual([]);
  });

  it('names the array itself, never an element, even for objects inside it', () => {
    const before = { rules: [{ id: 'r1', groupId: 'it' }] };
    const after = { rules: [{ id: 'r1', groupId: 'hr' }] };

    const changes = buildDeterministicDiff(before, after);

    expect(changes).toEqual([
      {
        op: 'replace',
        path: '/rules',
        before: [{ id: 'r1', groupId: 'it' }],
        after: [{ id: 'r1', groupId: 'hr' }],
      },
    ]);
    expect(changes.some((entry) => /\/rules\/(0|\d+)/u.test(entry.path))).toBe(false);
  });

  it('keeps the nested array at its own pointer inside an object that changed too', () => {
    const changes = buildDeterministicDiff(
      { items: [{ id: 'a', tags: ['x'] }], title: 'old' },
      { items: [{ id: 'a', tags: ['x', 'y'] }], title: 'new' },
    );

    expect(changes).toEqual([
      { op: 'replace', path: '/items', before: [{ id: 'a', tags: ['x'] }], after: [{ id: 'a', tags: ['x', 'y'] }] },
      { op: 'replace', path: '/title', before: 'old', after: 'new' },
    ]);
  });

  it('treats a root list like any other value', () => {
    expect(buildDeterministicDiff([1, 2], [2, 1])).toEqual([
      { op: 'replace', path: '', before: [1, 2], after: [2, 1] },
    ]);
    expect(buildDeterministicDiff([], [{ id: 'x' }])).toEqual([
      { op: 'replace', path: '', before: [], after: [{ id: 'x' }] },
    ]);
  });

  it('still replaces an array that changed kind instead of pairing index and key', () => {
    // W3.18 behaviour, unchanged: the container changed kind, so there is no
    // child-level reading of it.
    expect(buildDeterministicDiff({ items: [1, 2] }, { items: { '0': 1, '1': 2 } })).toEqual([
      { op: 'replace', path: '/items', before: [1, 2], after: { '0': 1, '1': 2 } },
    ]);
    expect(buildDeterministicDiff({ items: [] }, { items: null })).toEqual([
      { op: 'replace', path: '/items', before: [], after: null },
    ]);
  });

  it('records a list that appeared or disappeared whole, as it did before', () => {
    expect(buildDeterministicDiff({}, { tags: ['a'] })).toEqual([
      { op: 'add', path: '/tags', after: ['a'] },
    ]);
    expect(buildDeterministicDiff({ tags: ['a'] }, {})).toEqual([
      { op: 'remove', path: '/tags', before: ['a'] },
    ]);
  });

  it('never emits more than one entry per changed list, whatever the edit was', () => {
    const edits: readonly (readonly [JsonValue, JsonValue])[] = [
      [[], ['a']],
      [['a'], []],
      [['a', 'b'], ['b', 'a']],
      [['a', 'b', 'c'], ['a', 'c']],
      [[{ id: 1 }], [{ id: 2 }]],
    ];
    for (const [before, after] of edits) {
      const changes = buildDeterministicDiff({ list: before }, { list: after });
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({ op: 'replace', path: '/list' });
    }
  });
});
