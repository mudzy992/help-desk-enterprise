import { randomInt, randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import type { PoolClient } from 'pg';
import { PrismaClient } from '../../generated/prisma/client';
import { runWithRequestId } from '../request-context/request-context.storage';
import { createInstrumentedPool } from './create-instrumented-pool';
import {
  resetDbQueryCounters,
  takeDbQueryCount,
  takeDbQueryTrace,
} from './db-query-counter';
import {
  loadDatabasePoolConfiguration,
  toDatabasePoolConfig,
} from './load-database-pool-configuration';

const databaseUrl = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = databaseUrl ? describe : describe.skip;

describeIfDatabase('database timeout and instrumentation contract (W1.13, BA-xcut-11)', () => {
  jest.setTimeout(60_000);

  let prisma: PrismaClient | undefined;
  let pool: ReturnType<typeof createInstrumentedPool> | undefined;

  beforeAll(async () => {
    const configuration = loadDatabasePoolConfiguration(
      {
        DB_POOL_MAX: '4',
        DB_STATEMENT_TIMEOUT_MS: '1000',
        DB_LOCK_TIMEOUT_MS: '300',
        DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: '10000',
      },
      'api',
    );
    const queryPool = createInstrumentedPool(
      toDatabasePoolConfig(databaseUrl!, configuration),
    );
    pool = queryPool;
    const client = new PrismaClient({ adapter: new PrismaPg(queryPool) });
    prisma = client;
    await client.$connect();
  });

  afterAll(async () => {
    try {
      if (prisma !== undefined) await prisma.$disconnect();
    } finally {
      if (pool !== undefined) await pool.end();
    }
  });

  beforeEach(() => {
    resetDbQueryCounters();
  });

  it('applies statement, lock and idle-transaction timeouts inside Prisma interactive transactions', async () => {
    const client = prisma!;
    const settings = await client.$transaction(async (transaction) => {
      const rows = await transaction.$queryRaw<
        Array<{
          statementTimeoutMs: number;
          lockTimeoutMs: number;
          idleTransactionTimeoutMs: number;
        }>
      >`
        SELECT
          (EXTRACT(EPOCH FROM current_setting('statement_timeout')::interval) * 1000)::integer AS "statementTimeoutMs",
          (EXTRACT(EPOCH FROM current_setting('lock_timeout')::interval) * 1000)::integer AS "lockTimeoutMs",
          (EXTRACT(EPOCH FROM current_setting('idle_in_transaction_session_timeout')::interval) * 1000)::integer AS "idleTransactionTimeoutMs"
      `;
      return rows[0];
    });

    expect(settings).toEqual({
      statementTimeoutMs: 1_000,
      lockTimeoutMs: 300,
      idleTransactionTimeoutMs: 10_000,
    });
  });

  it('enforces statement and lock deadlines on checked-out clients', async () => {
    const queryPool = pool!;
    await expect(queryPool.query('SELECT pg_sleep(3)')).rejects.toMatchObject({
      code: '57014',
    });

    let owner: PoolClient | undefined;
    let waiter: PoolClient | undefined;
    const lockKey = randomInt(1, 2 ** 30).toString();
    try {
      owner = await queryPool.connect();
      waiter = await queryPool.connect();
      await owner.query('BEGIN');
      await owner.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
      await waiter.query('BEGIN');

      const startedAt = Date.now();
      await expect(
        waiter.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]),
      ).rejects.toMatchObject({ code: '55P03' });
      expect(Date.now() - startedAt).toBeLessThan(2_000);
    } finally {
      if (waiter !== undefined) {
        try {
          await waiter.query('ROLLBACK');
        } catch {
          // An aborted waiter transaction is rolled back here; a disconnected client
          // is released below and will be discarded by pg-pool.
        }
        waiter.release();
      }
      if (owner !== undefined) {
        try {
          await owner.query('ROLLBACK');
        } catch {
          // Preserve cleanup of the other client if PostgreSQL already closed one.
        }
        owner.release();
      }
    }
  });

  it('counts each pooled and interactive-transaction statement once and traces no bind values', async () => {
    const queryPool = pool!;
    const database = prisma!;
    const previous = process.env.DB_QUERY_TRACE;
    process.env.DB_QUERY_TRACE = 'true';
    try {
      const requestId = `db-pool-${randomUUID()}`;
      await runWithRequestId(requestId, async () => {
        await queryPool.query('SELECT $1::text AS value', ['pooled-secret']);
      });
      expect(takeDbQueryCount(requestId)).toBe(1);
      expect(takeDbQueryTrace(requestId)).toEqual(['SELECT']);

      const transactionRequestId = `db-transaction-${randomUUID()}`;
      await runWithRequestId(transactionRequestId, async () => {
        await database.$transaction(async (transaction) => {
          await transaction.$queryRaw`SELECT ${'transaction-secret'}::text AS value`;
          await transaction.$queryRaw`SELECT 2`;
        });
      });

      const count = takeDbQueryCount(transactionRequestId);
      const trace = takeDbQueryTrace(transactionRequestId);
      // BEGIN + two SELECTs + COMMIT. Counting is at the PoolClient boundary,
      // so the adapter's dedicated transaction client is visible exactly once.
      expect(count).toBe(4);
      expect(trace).toHaveLength(count);
      expect(trace.filter((label) => label === 'SELECT')).toHaveLength(2);
      expect(trace.join(',')).not.toContain('secret');
    } finally {
      if (previous === undefined) delete process.env.DB_QUERY_TRACE;
      else process.env.DB_QUERY_TRACE = previous;
    }
  });
});
