import { schemaCompatibilityQuery } from '../../common/database/database-runtime-contract';
import {
  runReadinessDatabaseProbe,
  type ReadinessDatabaseClient,
  type ReadinessDatabaseTransaction,
} from './readiness-database-probe';

/**
 * Executes the migration sentinel on the same bounded transaction path used by
 * readiness. `SELECT 1` alone only proves that PostgreSQL accepts a connection;
 * this query also requires the latest registered migration to have completed and
 * refuses any migration that is still pending.
 */
export async function assertSchemaCompatibility(
  tx: ReadinessDatabaseTransaction,
): Promise<void> {
  const compatibility = schemaCompatibilityQuery();
  const rows = await tx.$queryRawUnsafe<Array<{ readonly compatible: boolean }>>(
    compatibility.text,
    ...compatibility.values,
  );
  if (rows[0]?.compatible !== true) {
    throw new Error('database schema is not compatible');
  }
}

/** Production readiness entry point; exported so integration tests exercise it. */
export function probeSchemaCompatibility(
  prisma: ReadinessDatabaseClient,
  signal?: AbortSignal,
): Promise<void> {
  return runReadinessDatabaseProbe(prisma, assertSchemaCompatibility, { signal });
}
