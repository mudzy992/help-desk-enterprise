import {
  configActivationLockKey,
  lockConfigActivation,
} from './lock-config-activation';

function transactionWith(queryRaw: jest.Mock): Record<string, unknown> {
  return { $queryRaw: queryRaw };
}

describe('config activation lock (W3.27, BA-config-versioning-04)', () => {
  it('takes one transaction-scoped advisory lock, by name', async () => {
    const statements: string[] = [];
    const queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      statements.push(`${strings.join('?')} :: ${values.map(String).join(',')}`);
      return [{ locked: true }];
    });

    await expect(lockConfigActivation(transactionWith(queryRaw))).resolves.toBe(true);

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(statements[0]).toContain('pg_advisory_xact_lock');
    // Transaction-scoped on purpose: a crashed activation cannot leave it behind.
    expect(statements[0]).not.toContain('pg_advisory_lock');
    expect(statements[0]).toContain(`hashtext`);
    // Prisma cannot deserialize `void`; the cast is what makes the statement usable.
    expect(statements[0]).toContain('::text');
    expect(statements[0]).toContain(configActivationLockKey);
  });

  it('calls it on the transaction, never detached', async () => {
    const transaction: Record<string, unknown> = {};
    transaction.$queryRaw = function (this: unknown) {
      if (this !== transaction) {
        throw new TypeError('detached $queryRaw');
      }
      return Promise.resolve([]);
    };
    await expect(lockConfigActivation(transaction)).resolves.toBe(true);
  });

  it('is a no-op on a client without raw SQL (unit-test doubles)', async () => {
    await expect(lockConfigActivation({ configVersion: {} })).resolves.toBe(false);
    await expect(lockConfigActivation(null)).resolves.toBe(false);
  });
});
