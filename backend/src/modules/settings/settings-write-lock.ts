import { readSettingsRevision, settingsRevisionId } from './settings-revision';

/**
 * W3.26 (`BA-settings-03`): settings writes that depend on each other must
 * serialize.
 *
 * The dependency gate reads the whole table, projects the final state and only
 * then verifies it - all correct inside one snapshot, and useless when another
 * transaction commits a contradicting change in between. Two rows that do not
 * overlap (the parent and the dependent) never take a write conflict, so
 * PostgreSQL has no reason to stop either of them; the invariant is satisfied in
 * each transaction's own view and violated by the pair.
 *
 * The fix is one row that every settings write already touches: the
 * `ConfigRevision` row from W3.25. Taking `FOR UPDATE` on it before any state is
 * read turns concurrent settings writers into a queue. The second writer then
 * reads the first writer's committed rows, so its verification sees what is
 * really in the table. It also gives an unavoidable ordering: there is exactly
 * one lock row, so two writers cannot deadlock on each other.
 *
 * The lock is a no-op for transaction doubles without raw SQL (the in-memory
 * Prisma is single-writer), so every existing unit spec keeps working unchanged.
 */
type RawQuery = (
  strings: TemplateStringsArray,
  ...values: readonly unknown[]
) => Promise<unknown>;

/**
 * `$queryRaw` is a prototype method that reaches for `this` (`_createPrismaPromise`),
 * so it must be called *on* the transaction. Extracting it into a variable - which
 * is what a naive helper does - throws at runtime, and the install wizard found
 * that out for us (`/install/login-provider` -> 500). Every call below therefore
 * goes through the receiver.
 */
function rawQueryOf(transaction: unknown): RawQuery | null {
  if (transaction === null || typeof transaction !== 'object') {
    return null;
  }
  const candidate = (transaction as { $queryRaw?: unknown }).$queryRaw;
  if (typeof candidate !== 'function') {
    return null;
  }
  return (strings, ...values) =>
    Reflect.apply(candidate, transaction, [strings, ...values]) as Promise<unknown>;
}

/**
 * Locks the config domain for the rest of the transaction and returns the
 * revision the writer is working from.
 *
 * `expectedRevision` is checked against that number here, under the lock, and
 * not against a value read before the transaction started: the caller's number
 * may have been true when it was read and stale by the time it was written.
 */
export async function lockSettingsWrites(
  transaction: unknown,
): Promise<{ readonly revision: bigint; readonly locked: boolean }> {
  const query = rawQueryOf(transaction);
  if (query === null) {
    return {
      revision: await readSettingsRevision(transaction as never),
      locked: false,
    };
  }
  const rows = await query`SELECT "revision" FROM "ConfigRevision" WHERE "id" = ${settingsRevisionId} FOR UPDATE`;
  if (Array.isArray(rows) && rows.length > 0) {
    return {
      revision: await readSettingsRevision(transaction as never),
      locked: true,
    };
  }
  // A database that predates the seed: create the row, then take the lock. The
  // insert is idempotent, so two cold writers still both end up locking.
  await query`INSERT INTO "ConfigRevision" ("id", "revision", "updatedAt") VALUES (${settingsRevisionId}, 1, CURRENT_TIMESTAMP) ON CONFLICT ("id") DO NOTHING`;
  await query`SELECT "revision" FROM "ConfigRevision" WHERE "id" = ${settingsRevisionId} FOR UPDATE`;
  return {
    revision: await readSettingsRevision(transaction as never),
    locked: true,
  };
}
