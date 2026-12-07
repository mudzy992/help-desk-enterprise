import { changeLogErrorCodes, changeLogMaintenanceSettings } from './change-log.constants';
import { ChangeLogError } from './change-log.error';
import { assertChangeLogMaintenanceReason, enterChangeLogMaintenance } from './enter-change-log-maintenance';
import { deleteChangeLogRows } from './delete-change-log-rows';
import { isRootChangeLogClient } from './change-log-transaction';

/*
  W3.72 (`BA-clog-08`): the escape hatch has a lock and a logbook.

  The database refuses UPDATE/DELETE on `ChangeLog` unless the session named
  itself, so the only thing these tests have to prove is that the name is
  mandatory and that the setting is transaction-local — a session-level flag would
  leak to whatever request borrows the connection next.
*/

describe('change log maintenance session (W3.72)', () => {
  it('refuses an empty reason instead of opening the door quietly', async () => {
    const client = { $executeRaw: async () => 0 };
    await expect(enterChangeLogMaintenance(client, '   ')).rejects.toMatchObject({
      code: changeLogErrorCodes.maintenanceReasonRequired,
    });
    expect(() => assertChangeLogMaintenanceReason('')).toThrow(ChangeLogError);
  });

  it('sets both settings transaction-locally', async () => {
    const statements: { sql: string; values: readonly unknown[] }[] = [];
    const client = {
      $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        statements.push({ sql: strings.join('?'), values });
        return 0;
      },
    };

    await enterChangeLogMaintenance(client, 'anonymization: change log mentions');

    expect(statements).toHaveLength(1);
    expect(statements[0].values).toEqual([
      changeLogMaintenanceSettings.toggle,
      changeLogMaintenanceSettings.reason,
      'anonymization: change log mentions',
    ]);
    // The toggle is a literal in the statement, not a caller-supplied value.
    expect(statements[0].sql).toContain("set_config(");
    expect(statements[0].sql).toContain("'on'");
    expect(statements[0].sql).toContain(', true)');
  });

  it('trims the reason it records', async () => {
    expect(assertChangeLogMaintenanceReason('  retention: knowledge content  ')).toBe(
      'retention: knowledge content',
    );
  });
});

describe('deleteChangeLogRows (W3.72)', () => {
  it('opens its own transaction on a root client, so the setting cannot outlive it', async () => {
    const deleted: Record<string, unknown>[] = [];
    const client = {
      $connect: async () => undefined,
      $executeRaw: async () => 0,
      $transaction: async (callback: (client: unknown) => Promise<unknown>) => callback(client),
      changeLog: {
        create: async () => ({}),
        findFirst: async () => null,
        deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
          deleted.push(where);
          return { count: 1 };
        },
      },
    };

    expect(isRootChangeLogClient(client)).toBe(true);
    await deleteChangeLogRows(client, { where: { entityId: 'ticket-1' } });

    expect(deleted).toEqual([{ entityId: 'ticket-1' }]);
  });

  it('uses the transaction it was given instead of opening a second one', async () => {
    const deleted: Record<string, unknown>[] = [];
    const transaction = {
      $executeRaw: async () => 0,
      changeLog: {
        create: async () => ({}),
        findFirst: async () => null,
        deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
          deleted.push(where);
          return { count: 1 };
        },
      },
    };

    await deleteChangeLogRows(
      transaction,
      { where: { entityId: 'ticket-2' } },
      'integration test cleanup',
    );

    expect(deleted).toEqual([{ entityId: 'ticket-2' }]);
  });
});
