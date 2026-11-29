import type { Prisma } from '../../generated/prisma/client';
import type { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';

/*
  W2.44 (`BA-users-06`): the durable half of „this account's authorization changed“.

  User writes changed the row in their own transaction and then, **after** the
  commit, asked the (optional) invalidator to bump `authzVersion`, move the shared
  cache pointer and drop the live sockets. That call both bumps the version and
  swallows every failure, so a crash or a Redis outage between the commit and the
  call left the old grant reachable for the whole TTL while the API had already
  answered 2xx.

  Now the version is bumped **inside** the mutation's transaction — the same fence
  the group module uses since W2.43 — and one
  `cache.invalidate.authz.user` message per account is committed with it.
  `UserPrincipalInvalidationDispatcher` delivers the pointer move and the socket
  notice later, and a failed delivery throws, so the outbox keeps the
  retry/backoff state and finally dead-letters it for an operator.

  Deletion is the one case where nothing can be bumped afterwards, so the bump
  happens before the row goes; the dispatcher then publishes `null`, which drops
  the pointer instead of leaving it behind.
*/

/** Outbox topic suffix; the full topic is `cache.invalidate.authz.user`. */
export const userPrincipalInvalidationNamespace = 'authz.user';

export type UserPrincipalInvalidationInput = {
  readonly userId: string;
  /** `User.authzVersion` **after** the committed bump. Always `>= 1`. */
  readonly authzVersion: number;
};

export function userPrincipalInvalidationKey(userId: string): string {
  return `user:${userId}`;
}

/** `null` means the key is not ours; the dispatcher dead-letters it. */
export function readUserPrincipalInvalidationKey(key: string): string | null {
  const prefix = 'user:';
  if (!key.startsWith(prefix)) return null;
  const userId = key.slice(prefix.length).trim();
  if (userId.length === 0 || userId.length > 120) return null;
  return userId;
}

export async function scheduleUserPrincipalInvalidation(
  cacheInvalidation: Pick<CacheInvalidationService, 'schedule'> | undefined,
  transaction: Prisma.TransactionClient,
  input: UserPrincipalInvalidationInput,
): Promise<void> {
  if (cacheInvalidation === undefined) return;
  await cacheInvalidation.schedule(transaction, {
    namespace: userPrincipalInvalidationNamespace,
    key: userPrincipalInvalidationKey(input.userId),
    // Defensive floor: a zero revision would make `schedule` throw and roll back
    // a user change that is otherwise perfectly valid.
    revision: Math.max(1, Math.trunc(input.authzVersion)),
  });
}

/**
 * Bumps the account's version **inside** the caller's transaction and returns it,
 * so the same transaction can schedule exactly one message carrying that revision.
 *
 * Version before pointer, always: if the process dies right after the commit the
 * cached payload belongs to a version nobody asks for any more, and the queued
 * message still exists. A missing row (deleted concurrently) answers `null`; the
 * caller decides whether that is acceptable, and the pointer is dropped later.
 */
export async function bumpUserAuthzVersion(
  transaction: Prisma.TransactionClient,
  userId: string,
): Promise<number | null> {
  const id = userId.trim();
  if (id.length === 0) return null;
  try {
    const updated = await transaction.user.update({
      where: { id },
      data: { authzVersion: { increment: 1 } },
      select: { authzVersion: true },
    });
    return updated.authzVersion;
  } catch (error) {
    // P2025: the row is gone. Everything else must roll the mutation back.
    if (
      typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === 'P2025'
    ) {
      return null;
    }
    throw error;
  }
}
