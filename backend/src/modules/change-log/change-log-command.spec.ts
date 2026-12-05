import { createChangeLogCommand } from './change-log-command';
import {
  changeLogActions,
  changeLogEntityTypes,
  changeLogErrorCodes,
} from './change-log.constants';

/*
  W3.19 (`BA-clog-03`): the factory is the write-path contract — the subject is
  stated once and the diff is derived from it, so a row cannot describe a
  resource it does not name.
*/
describe('createChangeLogCommand (W3.19)', () => {
  it('derives the diff resource from the subject and builds op entries', () => {
    const command = createChangeLogCommand({
      entityType: changeLogEntityTypes.setting,
      entityId: 'private.auth.mode',
      action: changeLogActions.update,
      reason: 'Switch provider',
      before: { value: 'local' },
      after: { value: 'entra_ad' },
      actorUserId: 'admin-1',
    });
    expect(command.diff.resourceType).toBe(command.entityType);
    expect(command.diff.resourceId).toBe(command.entityId);
    expect(command.diff.changes).toEqual([
      { op: 'replace', path: '/value', before: 'local', after: 'entra_ad' },
    ]);
  });

  it('normalises the reason so a padded one cannot reach the row', () => {
    const command = createChangeLogCommand({
      entityType: changeLogEntityTypes.ticket,
      entityId: 'ticket-1',
      action: changeLogActions.update,
      reason: '   Guardrail duplicate   ',
      before: { status: 'open' },
      after: { status: 'closed' },
      actorUserId: null,
    });
    expect(command.reason).toBe('Guardrail duplicate');
  });

  it('carries the scope only when the caller has one', () => {
    const scoped = createChangeLogCommand({
      entityType: changeLogEntityTypes.routingRule,
      entityId: 'rule-1',
      action: changeLogActions.create,
      reason: 'Create rule',
      before: { groupId: null },
      after: { groupId: 'group-1' },
      actorUserId: 'admin-1',
      scopeOriginUnitId: 'unit-1',
      scopeServiceId: 'service-1',
    });
    expect(scoped.scopeOriginUnitId).toBe('unit-1');
    expect(scoped.scopeServiceId).toBe('service-1');

    const unscoped = createChangeLogCommand({
      entityType: changeLogEntityTypes.ticket,
      entityId: 'ticket-1',
      action: changeLogActions.update,
      reason: 'Edit',
      before: { title: 'a' },
      after: { title: 'b' },
      actorUserId: null,
    });
    expect('scopeOriginUnitId' in unscoped).toBe(false);
    expect('scopeServiceId' in unscoped).toBe(false);
  });

  it('refuses a command that could never describe a row', () => {
    expect(() =>
      createChangeLogCommand({
        entityType: changeLogEntityTypes.ticket,
        entityId: '',
        action: changeLogActions.update,
        reason: 'Edit',
        before: { title: 'a' },
        after: { title: 'b' },
        actorUserId: null,
      }),
    ).toThrow(expect.objectContaining({ code: changeLogErrorCodes.subjectRequired }));
    expect(() =>
      createChangeLogCommand({
        entityType: changeLogEntityTypes.ticket,
        entityId: 'ticket-1',
        action: changeLogActions.update,
        reason: '   ',
        before: { title: 'a' },
        after: { title: 'b' },
        actorUserId: null,
      }),
    ).toThrow(expect.objectContaining({ code: changeLogErrorCodes.reasonRequired }));
    expect(() =>
      createChangeLogCommand({
        entityType: changeLogEntityTypes.ticket,
        entityId: 'ticket-1',
        action: changeLogActions.delete,
        reason: 'Delete',
        before: {},
        after: {},
        actorUserId: null,
      }),
    ).toThrow(
      expect.objectContaining({ code: changeLogErrorCodes.diffContradictsAction }),
    );
  });

  it('keeps the create/delete direction of the snapshots visible in the diff', () => {
    const created = createChangeLogCommand({
      entityType: changeLogEntityTypes.ticket,
      entityId: 'ticket-1',
      action: changeLogActions.create,
      reason: 'Create',
      before: {},
      after: { title: 'a' },
      actorUserId: null,
    });
    expect(created.diff.changes).toEqual([
      { op: 'add', path: '/title', after: 'a' },
    ]);

    const deleted = createChangeLogCommand({
      entityType: changeLogEntityTypes.ticket,
      entityId: 'ticket-1',
      action: changeLogActions.delete,
      reason: 'Delete',
      before: { title: 'a' },
      after: {},
      actorUserId: null,
    });
    expect(deleted.diff.changes).toEqual([
      { op: 'remove', path: '/title', before: 'a' },
    ]);
  });
});
