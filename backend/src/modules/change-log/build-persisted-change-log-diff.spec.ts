import { buildChangeLogDiff } from './build-change-log-diff';
import { buildPersistedChangeLogDiff } from './build-persisted-change-log-diff';
import { changeLogActions, changeLogDiffOperations } from './change-log.constants';
import { changeLogDiffVersions, currentChangeLogDiffVersion } from './change-log-diff-version';
import { parsePersistedChangeLogDiff } from './parse-persisted-change-log-diff';
import type { ChangeLogCompactDiffEntry } from './change-log.types';

/*
  W3.77 (`BA-clog-13`): the row used to hold the same value three times — in
  `before`, in `after`, and in the `changes` entry describing it. These tests hold
  the writer to storing it once and the reader to putting it back exactly.
*/

const subject = { entityType: 'ticket', entityId: 'ticket-1' };
const description = 'x'.repeat(4096);

function diff() {
  return buildChangeLogDiff({
    action: changeLogActions.update,
    resourceType: 'ticket',
    resourceId: 'ticket-1',
    before: { status: 'new', description, assignee: null },
    after: { status: 'open', description: `${description}!` },
  });
}

describe('persisted change log diff (W3.77)', () => {
  it('stores the operation and the path, not a second copy of the value', () => {
    const persisted = buildPersistedChangeLogDiff(diff());

    expect(persisted.version).toBe(changeLogDiffVersions.compact);
    expect(persisted.version).toBe(currentChangeLogDiffVersion);
    for (const entry of persisted.changes as readonly ChangeLogCompactDiffEntry[]) {
      expect(Object.keys(entry).sort()).toEqual(['op', 'path']);
    }
    // The snapshots still hold the values — that is the point, not an omission.
    expect((persisted.after as { description: string }).description).toBe(`${description}!`);
  });

  it('costs about a third less for a row with a large changed value', () => {
    const persisted = buildPersistedChangeLogDiff(diff());
    const withValues = JSON.stringify({
      ...persisted,
      changes: diff().changes,
      version: changeLogDiffVersions.v2,
    });
    const stored = JSON.stringify(persisted);

    // Two copies of a 4 KiB description (before+after) plus the third copy in
    // `changes` was ~3×; now the third copy is gone.
    expect(withValues.length - stored.length).toBeGreaterThan(description.length * 2);
  });

  it('round-trips: what the writer stored is what the reader reports', () => {
    const parsed = parsePersistedChangeLogDiff(buildPersistedChangeLogDiff(diff()), subject);

    expect(parsed.status).toBe('current');
    expect(parsed.droppedEntries).toBe(0);
    expect(parsed.diff).toEqual(diff());
  });

  it('keeps every operation resolvable, including a removed key and a whole-array add', () => {
    const payload = buildChangeLogDiff({
      action: changeLogActions.update,
      resourceType: 'ticket',
      resourceId: 'ticket-1',
      before: { a: 1, b: 2 },
      after: { a: 1, b: 2, tags: ['x'] },
    });
    const parsed = parsePersistedChangeLogDiff(buildPersistedChangeLogDiff(payload), subject);

    expect(parsed.diff?.changes).toEqual([
      { op: changeLogDiffOperations.add, path: '/tags', after: ['x'] },
    ]);

    const removal = buildChangeLogDiff({
      action: changeLogActions.delete,
      resourceType: 'ticket',
      resourceId: 'ticket-1',
      before: { a: 1 },
      after: {},
    });
    expect(
      parsePersistedChangeLogDiff(buildPersistedChangeLogDiff(removal), subject).diff?.changes,
    ).toEqual([{ op: changeLogDiffOperations.remove, path: '/a', before: 1 }]);
  });

  it('never resolves a value the snapshots do not have', () => {
    // A compact row whose path is not in the snapshots is inconsistent, not
    // empty: the entry is dropped and counted instead of being shown as a change.
    const parsed = parsePersistedChangeLogDiff(
      {
        version: changeLogDiffVersions.compact,
        action: changeLogActions.update,
        resourceType: 'ticket',
        resourceId: 'ticket-1',
        before: { a: 1 },
        after: { a: 2 },
        changes: [
          { op: 'replace', path: '/a' },
          { op: 'add', path: '/nope' },
          { op: 'remove', path: '/gone' },
        ],
      },
      subject,
    );

    expect(parsed.droppedEntries).toBe(2);
    expect(parsed.diff?.changes).toEqual([{ op: 'replace', path: '/a', before: 1, after: 2 }]);
  });

  it('reads the snapshots, not a value smuggled into the entry', () => {
    /* A compact row is defined by where its values come from. An entry that also
       carries `after` is not more trustworthy than the snapshot — reading it would
       let a rewritten `changes` array disagree with `before`/`after` without the
       hash of either side changing (the digest covers both, so the row would
       verify while showing two different answers). */
    const parsed = parsePersistedChangeLogDiff(
      {
        version: changeLogDiffVersions.compact,
        action: changeLogActions.update,
        resourceType: 'ticket',
        resourceId: 'ticket-1',
        before: { a: 1 },
        after: { a: 2 },
        changes: [{ op: 'replace', path: '/a', before: 'LIE', after: 'LIE' }],
      },
      subject,
    );

    expect(parsed.diff?.changes).toEqual([{ op: 'replace', path: '/a', before: 1, after: 2 }]);
  });
});
