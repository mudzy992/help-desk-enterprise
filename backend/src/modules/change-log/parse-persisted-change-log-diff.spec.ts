import { changeLogActions, changeLogDiffOperations } from './change-log.constants';
import {
  changeLogDiffVersions,
  currentChangeLogDiffVersion,
  type PersistedChangeLogDiff,
} from './change-log-diff-version';
import { parsePersistedChangeLogDiff } from './parse-persisted-change-log-diff';
import {
  buildSealedChangeLogDiff,
  sealedChangeLogReasons,
} from './sealed-change-log-diff';
import { readJsonValue } from './read-json-value';

/*
  W3.75 (`BA-clog-11`): the reader used to cast. These tests pin the four answers
  it can give — current, legacy, unsupported, invalid — because the failure that
  mattered was not a crash: a row from another version was read as if it were
  this one, and "cannot be interpreted" looked exactly like "nothing changed".
*/

const subject = { entityType: 'ticket', entityId: 'ticket-1' };

/**
 * A row written before `version` existed: the key is **absent**, which is what a
 * real legacy row looks like. Spreading `version: undefined` would leave the key
 * present, and the parser is right to refuse that — JSON has no `undefined`.
 */
function withoutVersion(
  omit: readonly string[] = [],
): { readonly [key: string]: unknown } {
  const { version: _version, ...rest } = persisted();
  const row: { [key: string]: unknown } = { ...rest };
  for (const key of omit) {
    delete row[key];
  }
  return row;
}

/**
 * W3.77 (`BA-clog-13`): a row in the spelling this build wrote **before** compact
 * entries — its `changes` still carry their values. Kept as the ordinary fixture
 * because the strict reading of such a row is what must keep working.
 */
function persisted(overrides: Partial<PersistedChangeLogDiff> = {}): PersistedChangeLogDiff {
  return {
    version: changeLogDiffVersions.v2,
    action: changeLogActions.update,
    resourceType: 'ticket',
    resourceId: 'ticket-1',
    before: { status: 'new' },
    after: { status: 'open' },
    changes: [
      { op: changeLogDiffOperations.replace, path: '/status', before: 'new', after: 'open' },
    ],
    ...overrides,
  };
}

describe('parsePersistedChangeLogDiff (W3.75)', () => {
  it('reads a version 2 row under the strict rules, values and all', () => {
    const { version: _version, ...payload } = persisted();
    const parsed = parsePersistedChangeLogDiff(persisted(), subject);
    expect(parsed.status).toBe('current');
    expect(parsed.version).toBe(changeLogDiffVersions.v2);
    expect(parsed.reason).toBeNull();
    expect(parsed.droppedEntries).toBe(0);
    // The version is read *out* of the payload: it describes the row, it is not
    // part of the change the row reports.
    expect(parsed.diff).toEqual(payload);
  });

  it('reads a row written before the version existed, keeping both entry spellings', () => {
    const unversioned = {
      action: changeLogActions.update,
      resourceType: 'ticket',
      resourceId: 'ticket-1',
      before: { status: 'new' },
      after: { status: 'open' },
      changes: [
        { path: '/status', before: 'new', after: 'open' },
        { op: changeLogDiffOperations.add, path: '/assignee', after: 'user-1' },
      ],
    };
    const parsed = parsePersistedChangeLogDiff(unversioned, subject);
    expect(parsed.status).toBe('legacy');
    expect(parsed.version).toBeNull();
    expect(parsed.droppedEntries).toBe(0);
    expect(parsed.diff?.changes).toEqual([
      { op: 'replace', path: '/status', before: 'new', after: 'open' },
      { op: 'add', path: '/assignee', after: 'user-1' },
    ]);
  });

  it('accepts an explicit legacy version', () => {
    const parsed = parsePersistedChangeLogDiff(
      { ...persisted(), version: changeLogDiffVersions.legacy },
      subject,
    );
    expect(parsed.status).toBe('legacy');
    expect(parsed.version).toBeNull();
    expect(parsed.diff).not.toBeNull();
  });

  it('does not interpret a row written by a newer build', () => {
    const parsed = parsePersistedChangeLogDiff({ ...persisted(), version: 5 }, subject);
    expect(parsed.status).toBe('unsupported');
    expect(parsed.version).toBe(5);
    expect(parsed.diff).toBeNull();
    expect(parsed.reason).toContain('version 5');
  });

  it('reads the version this build writes now as current, and resolves its entries', () => {
    const parsed = parsePersistedChangeLogDiff(
      {
        version: currentChangeLogDiffVersion,
        action: changeLogActions.update,
        resourceType: 'ticket',
        resourceId: 'ticket-1',
        before: { status: 'new' },
        after: { status: 'open' },
        changes: [{ op: changeLogDiffOperations.replace, path: '/status' }],
      },
      subject,
    );
    expect(parsed.status).toBe('current');
    expect(parsed.version).toBe(currentChangeLogDiffVersion);
    expect(parsed.diff?.changes).toEqual([{ op: 'replace', path: '/status', before: 'new', after: 'open' }]);
  });

  it('reads a sealed row as sealed, and says why', () => {
    const parsed = parsePersistedChangeLogDiff(
      buildSealedChangeLogDiff(sealedChangeLogReasons.retention),
      subject,
    );
    expect(parsed.status).toBe('sealed');
    expect(parsed.sealedReason).toBe('retention');
    expect(parsed.version).toBe(changeLogDiffVersions.sealed);
    // Nothing to show is not the same as nothing changed.
    expect(parsed.diff).toBeNull();
    expect(parsed.reason).toBeNull();
  });

  it('reads the pre-version `{ redacted }` marker as sealed too', () => {
    const parsed = parsePersistedChangeLogDiff({ redacted: '[redacted]' }, subject);
    expect(parsed.status).toBe('sealed');
    expect(parsed.sealedReason).toBe('[redacted]');
    expect(parsed.version).toBeNull();
    expect(parsed.diff).toBeNull();
  });

  it('does not treat an arbitrary `redacted` field as a sealed marker', () => {
    /* Shape, not vocabulary: a v2 row that happens to carry `redacted` is still a
       v2 row, and a bare object with that key plus anything else is unreadable. */
    expect(
      parsePersistedChangeLogDiff({ ...persisted(), redacted: '[redacted]' }, subject).status,
    ).toBe('current');
    expect(parsePersistedChangeLogDiff({ redacted: '[redacted]', extra: 1 }, subject).status).toBe(
      'invalid',
    );
    expect(parsePersistedChangeLogDiff({ redacted: '' }, subject).status).toBe('invalid');
  });

  it('treats a version 3 row without a reason as damaged, not as newer', () => {
    const parsed = parsePersistedChangeLogDiff({ version: 3, sealed: {} }, subject);
    expect(parsed.status).toBe('invalid');
    expect(parsed.version).toBe(3);
    expect(parsed.reason).toContain('does not say why');
  });

  it('refuses a row whose shape cannot be read, instead of inventing values', () => {
    expect(parsePersistedChangeLogDiff(null, subject)).toMatchObject({
      status: 'invalid',
      diff: null,
    });
    expect(parsePersistedChangeLogDiff([persisted()], subject)).toMatchObject({
      status: 'invalid',
      diff: null,
    });
    expect(parsePersistedChangeLogDiff({ ...persisted(), version: '2' }, subject)).toMatchObject({
      status: 'invalid',
      version: null,
      diff: null,
    });
    expect(parsePersistedChangeLogDiff({ ...persisted(), version: 2.5 }, subject)).toMatchObject({
      status: 'invalid',
      diff: null,
    });
    expect(parsePersistedChangeLogDiff({ ...persisted(), version: 0 }, subject)).toMatchObject({
      status: 'invalid',
      version: 0,
      diff: null,
    });
  });

  it('never normalizes an action this build does not know', () => {
    /* A missing action is a legacy row and reads as `update`, which is what every
       reader has always done. A *named* action that is not in the vocabulary is a
       row from somewhere else — reading it as `update` would be a fabrication. */
    expect(
      parsePersistedChangeLogDiff({ ...persisted(), action: 'archive' }, subject).status,
    ).toBe('invalid');
    expect(
      parsePersistedChangeLogDiff({ ...persisted(), action: undefined }, subject).status,
    ).toBe('invalid');
    const legacyWithoutAction = withoutVersion(['action']);
    expect(parsePersistedChangeLogDiff(legacyWithoutAction, subject).status).toBe('legacy');
    expect(
      parsePersistedChangeLogDiff(legacyWithoutAction, subject).diff?.action,
    ).toBe(changeLogActions.update);
  });

  it('reads a snapshot that is not JSON as unreadable, not as null', () => {
    expect(
      parsePersistedChangeLogDiff({ ...persisted(), before: new Date() }, subject).status,
    ).toBe('invalid');
    expect(
      parsePersistedChangeLogDiff({ ...persisted(), after: { amount: Number.NaN } }, subject)
        .status,
    ).toBe('invalid');
    expect(parsePersistedChangeLogDiff(withoutVersion(['after']), subject).status).toBe(
      'legacy',
    );
  });

  it('counts the entries it had to drop, so the reader can say so', () => {
    const parsed = parsePersistedChangeLogDiff(
      {
        ...persisted(),
        changes: [
          { op: 'replace', path: '/status', before: 'new', after: 'open' },
          { op: 'move', path: '/status', from: '/a' },
          { op: 'add', path: '/assignee', after: Number.POSITIVE_INFINITY },
        ],
      },
      subject,
    );
    expect(parsed.status).toBe('current');
    expect(parsed.droppedEntries).toBe(2);
    expect(parsed.diff?.changes).toHaveLength(1);
  });

  it('requires a changes list only from the version that always has one', () => {
    expect(
      parsePersistedChangeLogDiff({ ...persisted(), changes: undefined }, subject).status,
    ).toBe('invalid');
    const legacy = parsePersistedChangeLogDiff(withoutVersion(['changes']), subject);
    expect(legacy.status).toBe('legacy');
    expect(legacy.diff?.changes).toEqual([]);
  });

  it('falls back to the row identity, never to a guessed one', () => {
    const parsed = parsePersistedChangeLogDiff(
      { ...persisted(), resourceType: '', resourceId: 7 },
      subject,
    );
    expect(parsed.diff?.resourceType).toBe('ticket');
    expect(parsed.diff?.resourceId).toBe('ticket-1');
  });

  it('keeps redactedPaths only when something was redacted', () => {
    expect(
      parsePersistedChangeLogDiff({ ...persisted(), redactedPaths: [] }, subject).diff
        ?.redactedPaths,
    ).toBeUndefined();
    expect(
      parsePersistedChangeLogDiff({ ...persisted(), redactedPaths: ['/apiKey'] }, subject).diff
        ?.redactedPaths,
    ).toEqual(['/apiKey']);
  });

  it('produces a payload the writer would accept as JSON', () => {
    const parsed = parsePersistedChangeLogDiff(withoutVersion(), subject);
    expect(readJsonValue(parsed.diff).ok).toBe(true);
  });
});
