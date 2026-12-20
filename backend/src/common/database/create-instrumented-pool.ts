import { Pool } from 'pg';
import type { PoolClient, PoolConfig } from 'pg';
import { getRequestId } from '../request-context/request-context.storage';
import { recordDbQuery } from './db-query-counter';

/**
 * Builds the pg pool Prisma talks through and counts each `client.query` invocation.
 *
 * Instrumenting `pool.query` alone misses the dedicated clients checked out for
 * Prisma interactive transactions. `pg.Pool` emits `connect` before a new
 * client is handed to a caller, so wrapping that client's `query` method once
 * covers both ordinary `pool.query(...)` calls and every query made through a
 * checked-out client, without double-counting the pool's internal delegation.
 */
export function createInstrumentedPool(config: string | PoolConfig): Pool {
  const pool = new Pool(
    typeof config === 'string' ? { connectionString: config } : config,
  );
  const instrumentedClients = new WeakSet<PoolClient>();
  pool.on('connect', (client) => {
    instrumentClient(client, instrumentedClients);
  });
  return pool;
}

function instrumentClient(
  client: PoolClient,
  instrumentedClients: WeakSet<PoolClient>,
): void {
  if (instrumentedClients.has(client)) {
    return;
  }
  instrumentedClients.add(client);

  const runQuery = client.query.bind(client);
  client.query = ((...args: Parameters<typeof runQuery>) => {
    recordDbQuery(
      getRequestId(),
      process.env.DB_QUERY_TRACE === 'true' ? describeQuery(args) : undefined,
    );
    return runQuery(...args);
  }) as typeof client.query;
}

/** Emits only SQL operation/table labels, never statement text or bind values. */
function describeQuery(args: readonly unknown[]): string {
  const first = args[0];
  const sql =
    typeof first === 'string'
      ? first
      : typeof first === 'object' && first !== null && 'text' in first &&
          typeof first.text === 'string'
        ? first.text
        : '';
  const operation = /\b(SELECT|INSERT|UPDATE|DELETE|WITH)\b/i.exec(sql)?.[1]?.toUpperCase() ?? 'SQL';
  const table = /\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:(?:"[^"]+"|[A-Za-z_][\w$]*)\s*\.\s*)?(?:"([^"]+)"|([A-Za-z_][\w$]*))/i.exec(
    sql,
  );
  const tableName = table?.[1] ?? table?.[2];
  return tableName === undefined ? operation : `${operation}:${tableName}`;
}
