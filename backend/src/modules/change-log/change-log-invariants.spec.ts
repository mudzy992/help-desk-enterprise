import { buildChangeLogDiff } from './build-change-log-diff';
import {
  changeLogActions,
  changeLogEntityTypes,
  changeLogErrorCodes,
  maximumChangeReasonLength,
} from './change-log.constants';
import { assertChangeLogInvariants } from './change-log-invariants';
import type { ChangeLogDiffPayload, JsonValue } from './change-log.types';

/*
  W3.19 (`BA-clog-03`). The recorder used to write whatever it was given, so the
  invariants lived only in prose. Each test below pins one of them to a refusal.
*/
describe('assertChangeLogInvariants (W3.19)', () => {
  const diff = (
    overrides: Partial<ChangeLogDiffPayload> = {},
  ): ChangeLogDiffPayload =>
    ({
      ...buildChangeLogDiff({
        action: changeLogActions.update,
        resourceType: changeLogEntityTypes.setting,
        resourceId: 'private.auth.mode',
        before: { value: 'local' },
        after: { value: 'entra_ad' },
      }),
      ...overrides,
    }) as ChangeLogDiffPayload;

  const input = (overrides: Record<string, unknown> = {}) => ({
    entityType: changeLogEntityTypes.setting,
    entityId: 'private.auth.mode',
    reason: 'Switch provider',
    actorUserId: 'admin-1',
    diff: diff(),
    ...overrides,
  });

  it('accepts a consistent row and normalises the reason and subject', () => {
    const command = assertChangeLogInvariants(
      input({ reason: '  Switch provider  ', entityType: ' setting ', entityId: ' private.auth.mode ' }) as never,
    );
    expect(command.reason).toBe('Switch provider');
    expect(command.entityType).toBe('setting');
    expect(command.entityId).toBe('private.auth.mode');
  });

  it('refuses a blank or oversized reason', () => {
    expect(() => assertChangeLogInvariants(input({ reason: '   ' }) as never)).toThrow(
      expect.objectContaining({ code: changeLogErrorCodes.reasonRequired }),
    );
    expect(() =>
      assertChangeLogInvariants(
        input({ reason: 'x'.repeat(maximumChangeReasonLength + 1) }) as never,
      ),
    ).toThrow(expect.objectContaining({ code: changeLogErrorCodes.reasonRequired }));
  });

  it('refuses a row without a subject', () => {
    expect(() =>
      assertChangeLogInvariants(input({ entityType: ' ' }) as never),
    ).toThrow(expect.objectContaining({ code: changeLogErrorCodes.subjectRequired }));
    expect(() => assertChangeLogInvariants(input({ entityId: '' }) as never)).toThrow(
      expect.objectContaining({ code: changeLogErrorCodes.subjectRequired }),
    );
  });

  it('refuses an action that is not in the catalogue', () => {
    expect(() =>
      assertChangeLogInvariants(
        input({
          diff: diff({ action: 'moved' as never, changes: [] }),
        }) as never,
      ),
    ).toThrow(expect.objectContaining({ code: changeLogErrorCodes.actionInvalid }));
  });

  it('refuses a row and a diff that describe different resources', () => {
    expect(() =>
      assertChangeLogInvariants(
        input({
          diff: buildChangeLogDiff({
            action: changeLogActions.update,
            resourceType: changeLogEntityTypes.setting,
            resourceId: 'private.auth.mode',
            before: { a: 1 },
            after: { a: 2 },
          }),
          entityId: 'private.auth.other',
        }) as never,
      ),
    ).toThrow(expect.objectContaining({ code: changeLogErrorCodes.resourceMismatch }));
    expect(() =>
      assertChangeLogInvariants(
        input({
          diff: buildChangeLogDiff({
            action: changeLogActions.update,
            resourceType: changeLogEntityTypes.ticket,
            resourceId: 'private.auth.mode',
            before: { a: 1 },
            after: { a: 2 },
          }),
        }) as never,
      ),
    ).toThrow(expect.objectContaining({ code: changeLogErrorCodes.resourceMismatch }));
  });

  it('refuses entries that do not match their operation', () => {
    // A row written by hand (or by code that bypassed `buildChangeLogDiff`) can
    // carry the pre-op shape; reading it back would silently become `replace`.
    expect(() =>
      assertChangeLogInvariants(
        input({
          diff: diff({
            changes: [{ path: '/value', before: 'local', after: 'entra_ad' } as never],
          }),
        }) as never,
      ),
    ).toThrow(expect.objectContaining({ code: changeLogErrorCodes.diffInvalid }));
    // An `add` without its value describes nothing.
    expect(() =>
      assertChangeLogInvariants(
        input({
          diff: diff({ changes: [{ op: 'add', path: '/value' } as never] }),
        }) as never,
      ),
    ).toThrow(expect.objectContaining({ code: changeLogErrorCodes.diffInvalid }));
    expect(() =>
      assertChangeLogInvariants(input({ diff: diff({ changes: 'none' as never }) }) as never),
    ).toThrow(expect.objectContaining({ code: changeLogErrorCodes.diffInvalid }));
    expect(() =>
      assertChangeLogInvariants(
        input({ diff: diff({ before: undefined as unknown as JsonValue }) }) as never,
      ),
    ).toThrow(expect.objectContaining({ code: changeLogErrorCodes.diffInvalid }));
  });

  it('refuses an action with no state on the side it talks about', () => {
    const create = (after: JsonValue) =>
      input({
        diff: buildChangeLogDiff({
          action: changeLogActions.create,
          resourceType: changeLogEntityTypes.setting,
          resourceId: 'private.auth.mode',
          before: {},
          after,
        }),
      }) as never;
    expect(() => assertChangeLogInvariants(create({}))).toThrow(
      expect.objectContaining({ code: changeLogErrorCodes.diffContradictsAction }),
    );

    const remove = (before: JsonValue) =>
      input({
        diff: buildChangeLogDiff({
          action: changeLogActions.delete,
          resourceType: changeLogEntityTypes.setting,
          resourceId: 'private.auth.mode',
          before,
          after: {},
        }),
      }) as never;
    expect(() => assertChangeLogInvariants(remove(null))).toThrow(
      expect.objectContaining({ code: changeLogErrorCodes.diffContradictsAction }),
    );
    expect(() => assertChangeLogInvariants(remove({}))).toThrow(
      expect.objectContaining({ code: changeLogErrorCodes.diffContradictsAction }),
    );

    const update = (before: JsonValue, after: JsonValue) =>
      input({
        diff: buildChangeLogDiff({
          action: changeLogActions.update,
          resourceType: changeLogEntityTypes.setting,
          resourceId: 'private.auth.mode',
          before,
          after,
        }),
      }) as never;
    expect(() => assertChangeLogInvariants(update({}, { value: 1 }))).toThrow(
      expect.objectContaining({ code: changeLogErrorCodes.diffContradictsAction }),
    );
    expect(() => assertChangeLogInvariants(update({ value: 1 }, {}))).toThrow(
      expect.objectContaining({ code: changeLogErrorCodes.diffContradictsAction }),
    );
  });

  /*
    Two rules from the audit are deliberately **not** enforced, because the corpus
    says they would reject legitimate writes. They are asserted here so the
    decision cannot be reversed by accident.
  */
  it('accepts a create whose before is a domain snapshot, not an empty object', () => {
    // Routing logs the resolution before and after the rule existed.
    const command = assertChangeLogInvariants({
      entityType: changeLogEntityTypes.routingRule,
      entityId: 'rule-1',
      reason: 'Create rule',
      actorUserId: 'admin-1',
      diff: buildChangeLogDiff({
        action: changeLogActions.create,
        resourceType: changeLogEntityTypes.routingRule,
        resourceId: 'rule-1',
        before: { groupId: 'previous-group' },
        after: { groupId: 'new-group' },
      }),
    });
    expect(command.diff.action).toBe('create');
  });

  it('accepts an update that changed nothing, because the operation still happened', () => {
    const command = assertChangeLogInvariants(
      input({
        diff: buildChangeLogDiff({
          action: changeLogActions.update,
          resourceType: changeLogEntityTypes.setting,
          resourceId: 'private.auth.mode',
          before: { value: 'local' },
          after: { value: 'local' },
        }),
      }) as never,
    );
    expect(command.diff.changes).toEqual([]);
  });

  /*
    W3.70 (`BA-clog-06`): the path became a JSON Pointer, so it has a shape that
    can be wrong. Because the write path runs the same reader, a corrupted escape
    is refused here — a row is never stored with a location nobody can resolve.
  */
  it('refuses an entry whose pointer cannot name a location', () => {
    expect(() =>
      assertChangeLogInvariants(
        input({
          diff: {
            ...buildChangeLogDiff({
              action: changeLogActions.update,
              resourceType: changeLogEntityTypes.setting,
              resourceId: 'private.auth.mode',
              before: { value: 'local' },
              after: { value: 'entra_ad' },
            }),
            changes: [{ op: 'replace', path: '/value~2x', before: 'local', after: 'entra_ad' }],
          } as never,
        }) as never,
      ),
    ).toThrow(/an entry does not match its operation/u);
  });
});
