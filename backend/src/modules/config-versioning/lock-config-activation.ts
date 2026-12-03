import { rawQueryOf } from '../../common/database/raw-query';

/**
 * W3.27 (`BA-config-versioning-04`): one activation at a time, application-wide.
 *
 * Activation reads the state machine ("is there an ACTIVE version, and which?"),
 * applies a whole snapshot and moves two rows. Two activations that both read
 * "the active version is X" cannot conflict in PostgreSQL - they touch different
 * rows - so both could commit and leave **two** ACTIVE versions. The database
 * invariant (partial unique index, migration `20271206100000_...`) makes that
 * impossible to store; this lock makes it impossible to *try*: the second
 * activation waits, then re-reads the state machine it just queued behind.
 *
 * A single advisory lock, not a row lock: there is no row that exists for sure
 * before the first activation, and `pg_advisory_xact_lock` is released by the
 * transaction itself, so a crashed activation cannot leave the lock behind.
 * Lock order is fixed everywhere (activation lock -> settings write lock), so
 * this cannot deadlock against the settings writers from `W3.26`.
 */
export const configActivationLockKey = 'config-versioning:activate';

/**
 * Takes the activation lock for the rest of the transaction. Returns `false` when
 * the transaction has no raw SQL (unit-test doubles), where the caller is the only
 * writer anyway and the state machine still re-reads inside the transaction.
 */
export async function lockConfigActivation(
  transaction: unknown,
): Promise<boolean> {
  const query = rawQueryOf(transaction);
  if (query === null) {
    return false;
  }
  // `hashtext` is stable inside a cluster, and the lock is transaction-scoped.
  //
  // The `::text` cast is not cosmetic: `pg_advisory_xact_lock` returns `void`, and
  // Prisma's raw-query deserializer refuses a column it has no scalar for ("this
  // column is marked as Unsupported in your Prisma schema"). Casting the result
  // keeps the statement a `SELECT` (so it can be read back) while giving Prisma a
  // type it knows. The CI integration run is where this showed up.
  await query`SELECT pg_advisory_xact_lock(hashtext(${configActivationLockKey}))::text AS "lock"`;
  return true;
}
