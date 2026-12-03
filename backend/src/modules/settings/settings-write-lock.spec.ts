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

  it('is a no-op for a transaction without raw SQL (the in-memory double)', async () => {
    const locked = await lockSettingsWrites({
      configRevision: { findUnique: async () => ({ revision: 9n }) },
    });
    expect(locked).toEqual({ revision: 9n, locked: false });
  });
});
