import { isRootChangeLogClient } from './change-log-transaction';
import { enterChangeLogMaintenance } from './enter-change-log-maintenance';

/*
  W3.72 (`BA-clog-08`): deletion is allowed, but never quiet.

  `ChangeLog` refuses DELETE (and TRUNCATE) unless the session opened a named
  maintenance session, and every allowed statement is recorded in
  `ChangeLogMaintenance`. Production flows that remove rows are the retention
  executors; test suites and the e2e cleanup script remove the rows they created.
  All of them come through here so the rule has one spelling instead of twenty:

  - a root client opens the transaction, because `set_config(..., true)` only
    lives as long as the transaction that asked for it — setting it on a pooled
    connection and deleting later would be a race against the pool;
  - a client that is already inside a transaction is used as it is.
*/

type ChangeLogDeleteClient = {
  readonly changeLog: {
    deleteMany: (args: { readonly where: Record<string, unknown> }) => Promise<unknown>;
  };
  readonly $executeRaw: (
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ) => Promise<number>;
  readonly $transaction?: (callback: (client: unknown) => Promise<unknown>) => Promise<unknown>;
};

/**
 * Removes change log rows inside a named maintenance session.
 *
 * The reason is required and recorded: "because a test said so" is a legitimate
 * answer, an empty one is not.
 */
export async function deleteChangeLogRows(
  client: ChangeLogDeleteClient,
  args: { readonly where: Record<string, unknown> },
  reason = 'test cleanup',
): Promise<void> {
  if (isRootChangeLogClient(client) && typeof client.$transaction === 'function') {
    await client.$transaction(async (transaction) => {
      const scoped = transaction as ChangeLogDeleteClient;
      await enterChangeLogMaintenance(scoped, reason);
      await scoped.changeLog.deleteMany(args);
    });
    return;
  }
  await enterChangeLogMaintenance(client, reason);
  await client.changeLog.deleteMany(args);
}
