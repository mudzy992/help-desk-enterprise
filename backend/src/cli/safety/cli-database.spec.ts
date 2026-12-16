import {
  CliDatabaseBudgetError,
  createCliStatementBudgetTracker,
  cliDatabaseErrorCode,
} from './cli-database';

describe('CLI statement and runtime budgets (W1.17, BA-xcut-25)', () => {
  it('counts statements and refuses the next query before it is sent', () => {
    const time = 100;
    const tracker = createCliStatementBudgetTracker(
      { maxStatements: 2, maxRuntimeMs: 1000 },
      () => time,
    );
    tracker.beforeQuery('SELECT 1');
    tracker.beforeQuery('UPDATE "User" SET "isActive" = false');
    expect(tracker.snapshot()).toMatchObject({ statements: 2, maxStatements: 2 });
    expect(() => tracker.beforeQuery('DELETE FROM "User"')).toThrow(
      new CliDatabaseBudgetError('CLI_STATEMENT_BUDGET_EXCEEDED'),
    );
    expect(tracker.snapshot().statements).toBe(2);
  });

  it('permits rollback after the statement budget is exhausted', () => {
    const tracker = createCliStatementBudgetTracker({ maxStatements: 1, maxRuntimeMs: 1000 });
    tracker.beforeQuery('SELECT 1');
    expect(() => tracker.beforeQuery('INSERT INTO "User" VALUES (1)')).toThrow(
      'CLI_STATEMENT_BUDGET_EXCEEDED',
    );
    expect(() => tracker.beforeQuery('ROLLBACK')).not.toThrow();
    expect(tracker.snapshot().statements).toBe(1);
  });

  it.each(['BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT cli_chunk', 'RELEASE SAVEPOINT cli_chunk'])(
    'does not spend the operation budget on %s',
    (sql) => {
      const tracker = createCliStatementBudgetTracker({ maxStatements: 1, maxRuntimeMs: 1000 });
      tracker.beforeQuery(sql);
      tracker.beforeQuery('SELECT 1');
      expect(tracker.snapshot().statements).toBe(1);
    },
  );

  it('tracks the count and maximum elapsed time of interactive transactions', () => {
    const tracker = createCliStatementBudgetTracker({ maxStatements: 10, maxRuntimeMs: 1000 });
    tracker.recordTransaction(18);
    tracker.recordTransaction(7);
    expect(tracker.snapshot()).toMatchObject({ transactionCount: 2, maxTransactionMs: 18 });
  });

  it('enforces a finite wall-clock budget and reports no SQL or bind values', () => {
    let time = 1_000;
    const tracker = createCliStatementBudgetTracker(
      { maxStatements: 10, maxRuntimeMs: 25 },
      () => time,
    );
    tracker.beforeQuery('SELECT secret FROM "AppSetting" WHERE value = $1');
    time += 26;
    let error: unknown;
    try {
      tracker.beforeQuery('UPDATE "AppSetting" SET value = $1');
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CliDatabaseBudgetError);
    expect(cliDatabaseErrorCode(error)).toBe('CLI_RUNTIME_BUDGET_EXCEEDED');
    expect(String(error)).not.toContain('AppSetting');
    expect(String(error)).not.toContain('secret');
  });
});
