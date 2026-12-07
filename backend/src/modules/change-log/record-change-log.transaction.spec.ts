import { changeLogActions, changeLogEntityTypes } from './change-log.constants';
import {
  ChangeLogTransactionError,
  asChangeLogTransaction,
  isChangeLogTransaction,
  isRootChangeLogClient,
  withChangeLog,
} from './change-log-transaction';
import { recordChangeLog } from './record-change-log';

/*
  W3.16 (`BA-clog-05`): the proof that a change log row cannot commit outside the
  transaction that performs the mutation.

  The root client is modelled as Prisma models it: it carries the connection
  lifecycle methods, an interactive transaction client does not. That difference is
  the runtime question this module asks, so the fakes below reproduce it exactly
  rather than trusting a naming convention.
*/

const diff = {
  action: changeLogActions.update,
  resourceType: changeLogEntityTypes.ticket,
  resourceId: 'ticket-1',
  before: { title: 'before' } as never,
  after: { title: 'after' } as never,
  changes: [],
};

const input = {
  entityType: changeLogEntityTypes.ticket,
  entityId: 'ticket-1',
  reason: 'test reason',
  diff,
  actorUserId: 'user-1',
};

function transactionClient(rows: { data: Record<string, unknown> }[]) {
  return {
    /* W3.72 (`BA-clog-08`): the recorder reads the chain head and takes the
       transaction-scoped lock before it writes. This double keeps no chain, so
       every row links to the genesis digest — these tests assert what was written,
       and the chain itself is proven by its own spec and against PostgreSQL. */
    $executeRaw: async () => 0,
    changeLog: {
      findFirst: async () => null,
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        rows.push({ data });
        return data;
      }),
    },
  };
}

function rootClient(rows: { data: Record<string, unknown> }[]) {
  const client = transactionClient(rows) as Record<string, unknown>;
  client.$connect = jest.fn();
  client.$disconnect = jest.fn();
  client.$transaction = jest.fn(async (callback: (client: unknown) => Promise<unknown>) =>
    callback(transactionClient(rows)),
  );
  return client;
}

describe('change-log transaction contract (W3.16)', () => {
  it('refuses a root client instead of writing a log that commits on its own', async () => {
    const rows: { data: Record<string, unknown> }[] = [];
    const client = rootClient(rows);
    expect(isRootChangeLogClient(client)).toBe(true);
    await expect(
      recordChangeLog(asChangeLogTransactionSafely(client), input),
    ).rejects.toBeInstanceOf(ChangeLogTransactionError);
    // The refusal happens before any write: no orphan history row.
    expect(rows).toHaveLength(0);
  });

  it('accepts a transaction client and brands it', async () => {
    const rows: { data: Record<string, unknown> }[] = [];
    const tx = transactionClient(rows);
    expect(isRootChangeLogClient(tx)).toBe(false);
    const branded = asChangeLogTransaction(tx);
    expect(isChangeLogTransaction(branded)).toBe(true);
    await recordChangeLog(branded, input);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.data).toMatchObject({ entityType: changeLogEntityTypes.ticket, entityId: 'ticket-1' });
  });

  it('opens a transaction for a root client and commits mutation + log together', async () => {
    const rows: { data: Record<string, unknown> }[] = [];
    const client = rootClient(rows);
    const result = await withChangeLog(client, async (transaction) => {
      expect(isChangeLogTransaction(transaction)).toBe(true);
      await recordChangeLog(transaction, input);
      await (transaction as unknown as { changeLog: { create: (args: unknown) => Promise<unknown> } }).changeLog.create({
        data: { entityType: changeLogEntityTypes.ticket, entityId: 'ticket-2' },
      });
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(client.$transaction).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(2);
  });

  it('adopts a transaction the caller already holds instead of opening a nested one', async () => {
    const rows: { data: Record<string, unknown> }[] = [];
    const tx = transactionClient(rows);
    const nested = jest.fn();
    (tx as Record<string, unknown>).$transaction = nested;
    await withChangeLog(tx, async (transaction) => {
      // The outer transaction is reused: a nested `$transaction` would commit
      // separately, which is the bug this package removes.
      expect(nested).not.toHaveBeenCalled();
      await recordChangeLog(transaction, input);
    });
    expect(nested).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
  });

  it('rolls the mutation and the log back together when the callback throws', async () => {
    const committed: { data: Record<string, unknown> }[] = [];
    const pending: { data: Record<string, unknown> }[] = [];
    const client = {
      $connect: jest.fn(),
      $disconnect: jest.fn(),
      $transaction: jest.fn(async (callback: (client: unknown) => Promise<unknown>) => {
        try {
          return await callback(transactionClient(pending));
        } catch (error) {
          // Prisma discards the whole transaction; the fake does the same.
          pending.length = 0;
          throw error;
        }
      }),
    };
    await expect(
      withChangeLog(client, async (transaction) => {
        await recordChangeLog(transaction, input);
        throw new Error('mutation failed');
      }),
    ).rejects.toThrow('mutation failed');
    expect(pending).toHaveLength(0);
    expect(committed).toHaveLength(0);
  });
});

/**
 * `asChangeLogTransaction` is the thing under test, so the first case has to reach
 * `recordChangeLog` with a client that was never branded. The cast is the only way
 * to express "somebody bypassed the wrapper" in a type-checked test.
 */
function asChangeLogTransactionSafely(client: unknown): never {
  return client as never;
}
