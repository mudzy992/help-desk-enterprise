import type { Prisma } from '../../generated/prisma/client';
import type { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';

/*
  W2.43 (`BA-groups-08`): the durable half of „this user's memberships changed“.

  Membership writes already commit the authoritative part — the row change and the
  `authzVersion` bump — in one transaction (W2.25). What was *not* durable was the
  follow-up: moving the shared cache pointer and telling every API instance to drop
  the live socket was a post-commit, best-effort call that swallowed Redis and
  database errors (`GroupsService.invalidateUsers` even caught the whole batch).
  A Redis outage, a restart or a crashed API process therefore lost the notice for
  good: nothing retried it, nothing recorded that it never happened.

  Now the intent is a row. `scheduleGroupMembershipInvalidation` runs **inside** the
  membership transaction and writes one `cache.invalidate.authz.group-membership`
  message per affected user, carrying the `authzVersion` that same transaction
  committed. `GroupMembershipInvalidationDispatcher` delivers it later, and a failed
  delivery throws, so the outbox keeps the retry/backoff/dead-letter state instead
  of the request path pretending the cache was dropped.

  Revision is the fence: a re-add followed by a second removal produces a new
  `authzVersion`, hence a new dedupe key, hence a new message. Replaying an older
  message cannot resurrect an older pointer because the dispatcher reads the current
  version from the database at delivery time.
*/

/** Outbox topic suffix; the full topic is `cache.invalidate.authz.group-membership`. */
export const groupMembershipInvalidationNamespace = 'authz.group-membership';

export type GroupMembershipInvalidationInput = {
  readonly userId: string;
  /** `User.authzVersion` **after** the committed bump. Always `>= 1`. */
  readonly authzVersion: number;
};

/**
 * The cache namespace is keyed by subject, not by group: losing one of five groups
 * still means the same principal context has to be re-read exactly once.
 */
export function groupMembershipInvalidationKey(userId: string): string {
  return `user:${userId}`;
}

/** `null` means the key is not ours; the dispatcher dead-letters it. */
export function readGroupMembershipInvalidationKey(key: string): string | null {
  const prefix = 'user:';
  if (!key.startsWith(prefix)) return null;
  const userId = key.slice(prefix.length).trim();
  if (userId.length === 0 || userId.length > 120) return null;
  return userId;
}

/**
 * Called inside the membership transaction. A writer without the service (a unit
 * test, a script) records nothing; correctness still rests on the committed version
 * fence, this row only turns the guaranteed cache miss into a prompt one.
 */
export async function scheduleGroupMembershipInvalidation(
  cacheInvalidation: Pick<CacheInvalidationService, 'schedule'> | undefined,
  transaction: Prisma.TransactionClient,
  input: GroupMembershipInvalidationInput,
): Promise<void> {
  if (cacheInvalidation === undefined) return;
  await cacheInvalidation.schedule(transaction, {
    namespace: groupMembershipInvalidationNamespace,
    key: groupMembershipInvalidationKey(input.userId),
    /*
      `authzVersion` starts at 1 and only increments, so the floor is defensive: a
      zero or fractional revision would make `CacheInvalidationService` throw
      `invalidRevision` and roll back a membership change that is otherwise fine.
    */
    revision: Math.max(1, Math.trunc(input.authzVersion)),
  });
}

/**
 * W2.43: bumps every affected user's `authzVersion` **inside** the caller's
 * transaction and returns the committed versions, so the same transaction can
 * schedule one message per user with the revision it committed.
 *
 * Version first, pointer later: if the process dies right after the commit the
 * cache is stale but *unreachable* (the key carries the version), and the queued
 * message still exists. The reverse order would leave a published pointer to a
 * version nobody committed.
 */
export async function bumpMemberAuthzVersions(
  transaction: Prisma.TransactionClient,
  userIds: readonly string[],
): Promise<readonly GroupMembershipInvalidationInput[]> {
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
  return rows.map((row) => ({ userId: row.id, authzVersion: row.authzVersion }));
}
