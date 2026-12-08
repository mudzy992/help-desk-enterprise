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
): Promise<number> {
  /* W3.76 (`BA-clog-12`): the count is returned so a caller that reports what it
     did (retention does) can state the number the database actually removed
     instead of the number it selected. */
  if (isRootChangeLogClient(client) && typeof client.$transaction === 'function') {
    let deleted = 0;
    await client.$transaction(async (transaction) => {
      const scoped = transaction as ChangeLogDeleteClient;
      await enterChangeLogMaintenance(scoped, reason);
      deleted = await countOf(await scoped.changeLog.deleteMany(args));
    });
    return deleted;
  }
  await enterChangeLogMaintenance(client, reason);
  return countOf(await client.changeLog.deleteMany(args));
}

function countOf(result: unknown): number {
  const count = (result as { readonly count?: unknown } | null)?.count;
  return typeof count === 'number' ? count : 0;
}
