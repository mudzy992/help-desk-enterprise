import {
  readinessDatabaseProbePolicy,
  runReadinessDatabaseProbe,
  type ReadinessDatabaseClient,
  type ReadinessDatabaseTransaction,
} from './readiness-database-probe';
import { readinessTimeouts } from './health-probes';

describe('readiness database probe deadline', () => {
  it('sets a transaction-local statement deadline and bounds pool/transaction wait', async () => {
    const tx: ReadinessDatabaseTransaction = {
      $executeRawUnsafe: jest.fn().mockResolvedValue(undefined),
      $queryRawUnsafe: jest.fn().mockResolvedValue([{ value: 1 }]),
    };
    const transaction = jest.fn(
      async (
        work: (client: ReadinessDatabaseTransaction) => Promise<unknown>,
        options: { readonly timeout?: number; readonly maxWait?: number },
      ) => {
        expect(options).toEqual({ maxWait: 500, timeout: 1_250 });
        return work(tx);
      },
    );
    const prisma = { $transaction: transaction } as unknown as ReadinessDatabaseClient;
    const work = jest.fn((client: ReadinessDatabaseTransaction) =>
      client.$queryRawUnsafe('SELECT 1'),
    );

    await expect(runReadinessDatabaseProbe(prisma, work)).resolves.toEqual([{ value: 1 }]);

    expect(tx.$queryRawUnsafe).toHaveBeenNthCalledWith(
      1,
      'SELECT set_config($1, $2, true)',
      'statement_timeout',
      '1000ms',
    );
    expect(work).toHaveBeenCalledWith(tx);
    expect(
      readinessDatabaseProbePolicy.maxWaitMs + readinessDatabaseProbePolicy.transactionTimeoutMs,
    ).toBeLessThan(readinessTimeouts.databaseMs);
    expect(
      readinessDatabaseProbePolicy.maxWaitMs + readinessDatabaseProbePolicy.transactionTimeoutMs,
    ).toBeLessThan(readinessTimeouts.writeMs);
  });

  it('does not acquire a transaction when the caller has already aborted', async () => {
    const controller = new AbortController();
    const reason = new Error('probe already cancelled');
    controller.abort(reason);
    const transaction = jest.fn();
    const prisma = { $transaction: transaction } as unknown as ReadinessDatabaseClient;

    await expect(
      runReadinessDatabaseProbe(prisma, async () => undefined, { signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('does not start probe work if cancellation arrives while setting the deadline', async () => {
    const controller = new AbortController();
    const tx: ReadinessDatabaseTransaction = {
      $executeRawUnsafe: jest.fn().mockResolvedValue(undefined),
      $queryRawUnsafe: async <T = unknown>(_sql: string, ..._values: unknown[]): Promise<T> => {
        controller.abort(new Error('probe cancelled during setup'));
        return undefined as T;
      },
    };
    const transaction = jest.fn(
      async (work: (client: ReadinessDatabaseTransaction) => Promise<unknown>) => work(tx),
    );
    const prisma = { $transaction: transaction } as unknown as ReadinessDatabaseClient;
    const work = jest.fn(async () => undefined);

    await expect(
      runReadinessDatabaseProbe(prisma, work, { signal: controller.signal }),
    ).rejects.toThrow('probe cancelled during setup');
    expect(work).not.toHaveBeenCalled();
  });

  it('rejects a statement deadline that is not shorter than the transaction deadline', async () => {
    const transaction = jest.fn();
    const prisma = { $transaction: transaction } as unknown as ReadinessDatabaseClient;

    await expect(
      runReadinessDatabaseProbe(prisma, async () => undefined, {
        policy: { statementTimeoutMs: 1_000, transactionTimeoutMs: 1_000 },
      }),
    ).rejects.toThrow('statement timeout must be shorter');
    expect(transaction).not.toHaveBeenCalled();
  });
});
