import {
  changeLogErrorCodes,
  changeLogMaintenanceSettings,
} from './change-log.constants';
import { ChangeLogError } from './change-log.error';

/*
  W3.72 (`BA-clog-08`): the one way to be allowed to rewrite the log.

  `ChangeLog` is append-only in the database — UPDATE, DELETE and TRUNCATE are
  refused by a trigger. Three product features legitimately rewrite rows anyway:
  anonymization (a subject is erased and the text naming them goes with it),
  and the retention executors (a value outlives its policy). Those flows, and the
  tests that clean up after themselves, open a maintenance session through this
  helper instead of being given a standing permission.

  A session is two session-local settings: a toggle and a reason. The trigger
  refuses a blank reason as firmly as it refuses a missing toggle, because an
  unnamed rewrite is exactly the case `BA-clog-08` describes. Every allowed
  statement is then recorded in `ChangeLogMaintenance` by an AFTER trigger, so the
  rewrite is never silent.

  `set_config(..., true)` is transaction-local: the permission dies with the
  transaction that asked for it and cannot leak to the next request that borrows
  the same pooled connection.
*/

export type ChangeLogMaintenanceClient = {
  readonly $executeRaw: (
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ) => Promise<number>;
};

export function assertChangeLogMaintenanceReason(reason: string): string {
  const trimmed = reason.trim();
  if (trimmed.length === 0) {
    throw new ChangeLogError(
      changeLogErrorCodes.maintenanceReasonRequired,
      'a change log maintenance session must say why it rewrites history',
    );
  }
  return trimmed;
}

export async function enterChangeLogMaintenance(
  client: ChangeLogMaintenanceClient,
  reason: string,
): Promise<void> {
  const normalized = assertChangeLogMaintenanceReason(reason);
  await client.$executeRaw`
    SELECT set_config(${changeLogMaintenanceSettings.toggle}, 'on', true),
           set_config(${changeLogMaintenanceSettings.reason}, ${normalized}, true)`;
}

/**
 * Runs `work` with the session opened, in one transaction when the client can
 * open one.
 *
 * A root `PrismaService` always can, and that is the path production takes: the
 * setting lives exactly as long as the rewrite it authorises. A double may not
 * have `$transaction`; refusing to run there would mean the rewrite paths could
 * only be tested against a database, so the callback is executed directly and the
 * session is set on the same client.
 */
export async function withChangeLogMaintenance<TClient extends ChangeLogMaintenanceClient, T>(
  client: TClient & {
    readonly $transaction?: (callback: (transaction: TClient) => Promise<T>) => Promise<T>;
  },
  reason: string,
  work: (transaction: TClient) => Promise<T>,
): Promise<T> {
  if (typeof client.$transaction === 'function') {
    return client.$transaction(async (transaction) => {
      await enterChangeLogMaintenance(transaction, reason);
      return work(transaction);
    });
  }
  await enterChangeLogMaintenance(client, reason);
  return work(client);
}
