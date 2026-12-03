import type { PrismaService } from '../../common/prisma/prisma.service';
import { createConfigStaleError } from './settings.error';

/**
 * W3.26 (`BA-settings-03`): the transaction a settings write runs in.
 *
 * The type is derived from `PrismaService` rather than written out, so the
 * narrow install transaction shape stays the only place that deliberately
 * narrows Prisma.
 */
export type SettingsTransaction = Parameters<
  Parameters<PrismaService['$transaction']>[0]
>[0];

/**
 * One retry, not a backoff loop: a settings write is user-initiated and a
 * second failure means somebody else is writing in a tight loop, which the
 * administrator should see as `CONFIG_STALE` instead of waiting on us.
 */
export const settingsTransactionMaxAttempts = 2;

/**
 * PostgreSQL's `serialization_failure` and `deadlock_detected`, and the Prisma
 * code for "write conflict / deadlock in an interactive transaction". With the
 * single-row lock in `settings-write-lock.ts` neither should happen, but a
 * writer that bypasses the lock (a migration, an operator with psql) can still
 * make one fire, and failing that request with "stale" is right.
 */
export function isConcurrencyConflict(error: unknown): boolean {
  if (error === null || typeof error !== 'object') {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  if (code === 'P2034' || code === '40001' || code === '40P01') {
    return true;
  }
  const message = (error as { message?: unknown }).message;
  if (typeof message !== 'string') {
    return false;
  }
  return (
    message.includes('could not serialize access') ||
    message.includes('deadlock detected') ||
    message.includes('40001') ||
    message.includes('40P01')
  );
}

export async function runSettingsTransaction<T>(
  prisma: PrismaService,
  work: (transaction: SettingsTransaction) => Promise<T>,
): Promise<T> {
  let attempt = 1;
  for (;;) {
    try {
      return await prisma.$transaction(work);
    } catch (error) {
      if (!isConcurrencyConflict(error) || attempt >= settingsTransactionMaxAttempts) {
        if (isConcurrencyConflict(error)) {
          throw createConfigStaleError({
            expectedRevision: null,
            actualRevision: null,
            retryable: true,
          });
        }
        throw error;
      }
      attempt += 1;
    }
  }
}
