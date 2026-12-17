import { lockSettingsWrites } from './settings-write-lock';

function rawCapable(rows: readonly unknown[]) {
  const queries: string[] = [];
  const queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: readonly unknown[]) => {
    const sql = strings.join('?').replace(/\s+/g, ' ').trim();
    queries.push(`${sql} :: ${values.map(String).join(',')}`);
    return rows;
  });
  const transaction: Record<string, unknown> = { $queryRaw: queryRaw };
  return { transaction, queries, queryRaw };
}

describe('settings write lock (W3.26, BA-settings-03)', () => {
  it('takes a row lock on the one config revision row before anything else', async () => {
    const { transaction, queries } = rawCapable([{ revision: 4n }]);
    transaction.configRevision = {
      findUnique: async () => ({ revision: 4n }),
    };

    const locked = await lockSettingsWrites(transaction);

    expect(locked).toEqual({ revision: 4n, locked: true });
    // Exactly one statement: the lock. A read before it would be the race.
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('SELECT "revision" FROM "ConfigRevision"');
    expect(queries[0]).toContain('FOR UPDATE');
    expect(queries[0]).toContain('settings');
  });

  it('creates the row first when a database predates the seed', async () => {
    const queries: string[] = [];
    let call = 0;
    const queryRaw = jest.fn(async (strings: TemplateStringsArray) => {
      call += 1;
      queries.push(strings.join('?').replace(/\s+/g, ' ').trim());
      return call === 1 ? [] : [{ revision: 1n }];
    });
    const transaction = {
      $queryRaw: queryRaw,
      configRevision: { findUnique: async () => ({ revision: 1n }) },
    };

    await lockSettingsWrites(transaction);

    expect(queries.map((sql) => sql.split(' ').slice(0, 2).join(' '))).toEqual([
      'SELECT "revision"',
      'INSERT INTO',
      'SELECT "revision"',
    ]);
  });

  it('calls $queryRaw on the transaction, never as a detached function', async () => {
    // Prisma's `$queryRaw` is a prototype method that uses `this`; a helper that
    // pulls it into a variable throws at runtime (and the install wizard 500'd).
    const transaction: Record<string, unknown> = {
      configRevision: { findUnique: async () => ({ revision: 1n }) },
    };
    transaction.$queryRaw = function (this: unknown, strings: TemplateStringsArray) {
      if (this !== transaction) {
        throw new TypeError('Cannot read properties of undefined (reading "_createPrismaPromise")');
      }
      expect(strings.join('?')).toContain('FOR UPDATE');
      return Promise.resolve([{ revision: 1n }]);
    };

    await expect(lockSettingsWrites(transaction)).resolves.toEqual({
      revision: 1n,
      locked: true,
    });
  });

  it('is a no-op for a transaction without raw SQL (the in-memory double)', async () => {
    const locked = await lockSettingsWrites({
      configRevision: { findUnique: async () => ({ revision: 9n }) },
    });
    expect(locked).toEqual({ revision: 9n, locked: false });
  });

  it('uses the initial revision for a single-writer double without the delegate', async () => {
    const queryRaw = jest.fn();
    await expect(lockSettingsWrites({ $queryRaw: queryRaw })).resolves.toEqual({
      revision: 1n,
      locked: false,
    });
    expect(queryRaw).not.toHaveBeenCalled();
  });
});
