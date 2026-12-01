import type { Prisma } from '../../generated/prisma/client';
import type { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';

/*
  W2.60 (`BA-organizational-units-05`): the durable half of „a unit write moved
  somebody's authorization context".

  The finding: the invalidator in `OrganizationalUnitsService` is `@Optional`, and
  the mapping/delete/rename paths called it **after** the commit inside a
  `try/catch` that swallowed everything. No retry, no outbox, no record that the
  notice was ever owed. With Redis down — or with the provider simply not wired —
  a user kept the old home unit, the old policy scope and the old role grants for
  the whole cache TTL (60 s) after the row that removed them had committed.

  The authoritative half already exists and is untouched: `User.authzVersion`. The
  loader compares the cached payload's version against that column on **every**
  cache hit (`matchesDurableAuthority`), so a payload written before the bump can
  never be served again. What was missing is the bump itself: it happened after
  the commit, in the swallowing call. It now happens **inside** the write's
  transaction, together with a message that owns the delivery:

  | korak | gdje | šta garantuje |
  | --- | --- | --- |
  | `authzVersion` bump | u transakciji pisanja | stari payload je nedostupan odmah, bez Redisa |
  | `cache.invalidate.authz.organizational-unit` red | istoj transakciji | obavijest se ne gubi: retry/backoff/dead-letter |
  | `publishCommittedUserInvalidation` | `OrganizationalUnitPrincipalInvalidationDispatcher` | pointer i socket se pomjeraju kad Redis proradi |

  A swallowed post-commit call can now only **delay** the tombstone, never lose
  it — and the delay does not open a window, because the fence already closed it.
*/

/** Outbox topic suffix; the full topic is `cache.invalidate.authz.organizational-unit`. */
export const organizationalUnitPrincipalInvalidationNamespace =
  'authz.organizational-unit';

export type OrganizationalUnitPrincipalCommit = {
  readonly userId: string;
  /** `User.authzVersion` **after** the committed bump. Always `>= 1`. */
  readonly authzVersion: number;
};

/**
 * The cache namespace is keyed by subject, not by unit: losing one of several
 * units still means the same principal context has to be re-read exactly once.
 */
/**
 * How a unit write asks for the already-committed versions to be published. The
 * hook never throws on the request path (a committed write must not fail because
 * a cache could not be told about it); the durable retry lives in the dispatcher.
 */
export type OrganizationalUnitPrincipalPublishHook = (
  committed: readonly OrganizationalUnitPrincipalCommit[],
) => Promise<unknown>;

export function organizationalUnitPrincipalInvalidationKey(userId: string): string {
  return `user:${userId}`;
}

/** `null` means the key is not ours; the dispatcher dead-letters it. */
export function readOrganizationalUnitPrincipalInvalidationKey(
  key: string,
): string | null {
  const prefix = 'user:';
  if (!key.startsWith(prefix)) return null;
  const userId = key.slice(prefix.length).trim();
  if (userId.length === 0 || userId.length > 120) return null;
  return userId;
}

/**
 * Bumps every affected user's `authzVersion` **inside** the caller's transaction
 * and returns the committed versions, so the same transaction can schedule one
 * message per user carrying the revision it committed.
 *
 * Version first, pointer later: if the process dies right after the commit the
 * cache is stale but *unreachable* (the payload key carries the version), and the
 * queued message still exists. The reverse order would leave a published pointer
 * to a version nobody committed.
 */
export async function bumpOrganizationalUnitPrincipalVersions(
  transaction: Prisma.TransactionClient,
  userIds: readonly string[],
): Promise<readonly OrganizationalUnitPrincipalCommit[]> {
  const ids = [...new Set(userIds.map((userId) => userId.trim()))].filter(
    (userId) => userId.length > 0,
  );
  if (ids.length === 0) return [];
  await transaction.user.updateMany({
    where: { id: { in: ids } },
    data: { authzVersion: { increment: 1 } },
  });
  const rows = await transaction.user.findMany({
    where: { id: { in: ids } },
    select: { id: true, authzVersion: true },
  });
  return rows
    .map((row) => ({ userId: row.id, authzVersion: row.authzVersion }))
    .sort((left, right) => left.userId.localeCompare(right.userId));
}

/**
 * Called inside the write transaction. A writer without the service (a unit test,
 * a script) records nothing; correctness still rests on the committed version
 * fence, this row only turns the guaranteed cache miss into a prompt one.
 */
export async function scheduleOrganizationalUnitPrincipalInvalidation(
  cacheInvalidation: Pick<CacheInvalidationService, 'schedule'> | undefined,
  transaction: Prisma.TransactionClient,
  committed: readonly OrganizationalUnitPrincipalCommit[],
): Promise<void> {
  if (cacheInvalidation === undefined || committed.length === 0) return;
  for (const entry of committed) {
    await cacheInvalidation.schedule(transaction, {
      namespace: organizationalUnitPrincipalInvalidationNamespace,
      key: organizationalUnitPrincipalInvalidationKey(entry.userId),
      /*
        `authzVersion` starts at 1 and only increments, so the floor is
        defensive: a zero or fractional revision would make
        `CacheInvalidationService` throw `invalidRevision` and roll back a unit
        write that is otherwise fine.
      */
      revision: Math.max(1, Math.trunc(entry.authzVersion)),
    });
  }
}
