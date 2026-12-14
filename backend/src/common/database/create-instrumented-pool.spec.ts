import { Pool } from 'pg';
import type { PoolClient, PoolConfig } from 'pg';
import { runWithRequestId } from '../request-context/request-context.storage';
import {
  readTotalDbQueries,
  resetDbQueryCounters,
  takeDbQueryCount,
  takeDbQueryTrace,
} from './db-query-counter';
import { createInstrumentedPool } from './create-instrumented-pool';

describe('createInstrumentedPool', () => {
  let pool: Pool | undefined;

  beforeEach(() => {
    resetDbQueryCounters();
    pool = undefined;
  });

  afterEach(async () => {
    await pool?.end();
  });

  function createPool(
    config: string | PoolConfig = 'postgresql://localhost:5432/unused',
  ) {
    pool = createInstrumentedPool(config);
    return pool;
  }

  function attachClient(target: Pool) {
    const query = jest.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    const client = { query } as unknown as PoolClient;
    target.emit('connect', client);
    return { client, query };
  }

  it('counts statements made on a checked-out transaction client', async () => {
    const target = createPool();
    const { client, query } = attachClient(target);

    await runWithRequestId('request-transaction', async () => {
      await client.query('BEGIN');
      await client.query('SELECT 1');
      await client.query('COMMIT');
    });

    expect(takeDbQueryCount('request-transaction')).toBe(3);
    expect(readTotalDbQueries()).toBe(3);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('records only operation/table labels and never bind values when tracing is enabled', async () => {
    const previous = process.env.DB_QUERY_TRACE;
    process.env.DB_QUERY_TRACE = 'true';
    try {
      const target = createPool();
      const { client } = attachClient(target);

      await runWithRequestId('request-trace', async () => {
        await client.query(
          'select "id" from "public"."Ticket" where "id" = $1',
          ['secret-id'],
        );
      });

      expect(takeDbQueryTrace('request-trace')).toEqual(['SELECT:Ticket']);
      expect(readTotalDbQueries()).toBe(1);
    } finally {
      if (previous === undefined) delete process.env.DB_QUERY_TRACE;
      else process.env.DB_QUERY_TRACE = previous;
    }
  });

  it('does not wrap or count the same client twice if it is announced twice', async () => {
    const target = createPool();
    const { client, query } = attachClient(target);
    target.emit('connect', client);

    await runWithRequestId('request-one-client', async () => {
      await client.query('SELECT 1');
    });

    expect(takeDbQueryCount('request-one-client')).toBe(1);
    expect(readTotalDbQueries()).toBe(1);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('accepts a bare connection string like the previous adapter call', () => {
    const target = createPool('postgresql://localhost:5432/unused');

    expect(target).toBeInstanceOf(Pool);
    expect(readTotalDbQueries()).toBe(0);
  });
});
