import { probeQueueWrite, queueProbeDependencies, readinessQueueProbeName } from './queue-write-probe';
import { probeDatabaseWrite } from './database-write-probe';
import { readinessDegradedReason } from './health-probes';

/*
  W1.10 (`BA-xcut-12`): the two probes that make `/health/ready` prove a write.

  Both are written against a fake of the thing they touch, because what matters is
  the *shape*: add then read back, insert then roll back, and never leave a row or a
  job behind when the stack is broken.
*/

describe('database write probe', () => {
  const transaction = (work: (tx: unknown) => Promise<unknown>, options: unknown) => {
    expect(options).toEqual({ maxWait: 500, timeout: 1_250 });
    return work(tx);
  };
  const tx = {
    $executeRawUnsafe: jest.fn(),
    $queryRawUnsafe: jest.fn(),
  };
  const prisma = { $transaction: jest.fn() } as never;

  beforeEach(() => {
    jest.clearAllMocks();
    tx.$queryRawUnsafe.mockResolvedValue([{ value: { probe: 'run-1' } }]);
    tx.$executeRawUnsafe.mockResolvedValue(1);
    (prisma as { $transaction: jest.Mock }).$transaction.mockImplementation(transaction);
  });

  it('inserts, reads its own row back, and rolls back — never commits', async () => {
    /*
      Prisma rolls back and **re-throws** whatever the callback threw, so this fake
      does the same: the probe must recognise its own rollback marker as success and
      let any other error through. If it read "callback threw" as a healthy signal,
      a permission error would be reported as a passing write.
    */
    let thrown: unknown;
    (prisma as { $transaction: jest.Mock }).$transaction.mockImplementation(
      async (work: (client: unknown) => Promise<unknown>) => {
        try {
          return await work(tx);
        } catch (error) {
          thrown = error;
          throw error;
        }
      },
    );
    await expect(probeDatabaseWrite(prisma, 'run-1')).resolves.toBeUndefined();
    expect((thrown as Error).name).toBe('RollbackReadinessProbe');
    expect(tx.$executeRawUnsafe).toHaveBeenCalledTimes(1);
    const [sql, key] = tx.$executeRawUnsafe.mock.calls[0] as [string, string];
    expect(sql).toContain('INSERT INTO "AppSetting"');
    // The real enum is PUBLIC | PRIVATE — a value the column does not accept would
    // make the probe report "cannot write" on a perfectly writable database.
    expect(sql).toContain("'PUBLIC'");
    expect(key).toContain('__health_write_probe__');
    expect(tx.$queryRawUnsafe).toHaveBeenCalledTimes(2);
    expect(tx.$queryRawUnsafe).toHaveBeenNthCalledWith(
      1,
      'SELECT set_config($1, $2, true)',
      'statement_timeout',
      '1000ms',
    );
    expect(tx.$queryRawUnsafe).toHaveBeenNthCalledWith(
      2,
      'SELECT "value" FROM "AppSetting" WHERE "key" = $1',
      key,
    );
  });

  it('fails when the row it wrote cannot be read back', async () => {
    tx.$queryRawUnsafe.mockResolvedValue([]);
    (prisma as { $transaction: jest.Mock }).$transaction.mockImplementation(
      async (work: (client: unknown) => Promise<unknown>) => work(tx),
    );
    await expect(probeDatabaseWrite(prisma, 'run-1')).rejects.toThrow(/read back/);
  });

  it('fails when the role may not insert at all', async () => {
    tx.$executeRawUnsafe.mockRejectedValue(new Error('permission denied for table AppSetting'));
    (prisma as { $transaction: jest.Mock }).$transaction.mockImplementation(
      async (work: (client: unknown) => Promise<unknown>) => work(tx),
    );
    await expect(probeDatabaseWrite(prisma, 'run-1')).rejects.toThrow(/permission denied/);
  });
});

describe('queue write probe', () => {
  const dependencies = (overrides: Partial<Parameters<typeof probeQueueWrite>[0]> = {}) => ({
    add: jest.fn().mockResolvedValue({ id: 'probe-1' }),
    find: jest.fn().mockResolvedValue({ id: 'probe-1' }),
    remove: jest.fn().mockResolvedValue(1),
    ...overrides,
  });

  it('adds, confirms it landed, then removes it', async () => {
    const deps = dependencies();
    await probeQueueWrite(deps, () => 'nonce-1');
    expect(deps.add).toHaveBeenCalledWith(readinessQueueProbeName, {
      probe: readinessQueueProbeName,
      nonce: 'nonce-1',
    });
    expect(deps.find).toHaveBeenCalledWith('probe-1');
    expect(deps.remove).toHaveBeenCalledWith('probe-1');
  });

  it('fails when the add returns no id', async () => {
    const deps = dependencies({ add: jest.fn().mockResolvedValue({}) });
    await expect(probeQueueWrite(deps)).rejects.toThrow(/without an id/);
  });

  it('fails when the job is lost between add and get — and still cleans up', async () => {
    const deps = dependencies({ find: jest.fn().mockResolvedValue(null) });
    await expect(probeQueueWrite(deps)).rejects.toThrow(/lost the probe job/);
    expect(deps.remove).toHaveBeenCalledWith('probe-1');
  });

  it('a failing remove does not turn a healthy queue into a failure', async () => {
    const deps = dependencies({ remove: jest.fn().mockRejectedValue(new Error('job already removed')) });
    await expect(probeQueueWrite(deps)).resolves.toBeUndefined();
  });

  it('the failure reason is a closed vocabulary entry, not an error message', () => {
    expect(readinessDegradedReason.queue).toBe('queue_write');
  });

  it('adapter wires bullmq options that cannot retry or accumulate probe jobs', () => {
    const add = jest.fn().mockResolvedValue({ id: '1' });
    const getJob = jest.fn().mockResolvedValue({ id: '1' });
    const remove = jest.fn().mockResolvedValue(1);
    const deps = queueProbeDependencies({ add, getJob, remove } as never, 'health-probe-process-1');
    return deps.add(readinessQueueProbeName, { nonce: 'n' }).then(() => {
      expect(add).toHaveBeenCalledWith(
        readinessQueueProbeName,
        { nonce: 'n' },
        expect.objectContaining({
          jobId: 'health-probe-process-1',
          attempts: 1,
          removeOnComplete: true,
          removeOnFail: true,
        }),
      );
    });
  });
});
