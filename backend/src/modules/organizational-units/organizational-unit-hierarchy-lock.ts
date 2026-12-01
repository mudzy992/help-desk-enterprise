import type { Prisma } from '../../generated/prisma/client';

/**
 * W2.59 (`BA-organizational-units-03`) — one lock for the whole unit tree.
 *
 * The audit's finding was not about identity but about ordering: every
 * hierarchy write read the current row, the parent, the descendants and the
 * conflicts **before** `$transaction`, then the transaction rewrote that subtree
 * blindly. Two requests could pass every check on the same snapshot, and the
 * later write then produced a parent/path/DN combination that never existed in
 * any single state (W2.58 closed the identity half of the problem with the
 * `lower("distinguishedName")` index; an index cannot order two writers).
 *
 * The lock is a **transaction-scoped** `pg_advisory_xact_lock` and is taken first by
 * every writer that changes the tree:
 *
 * | writer | file |
 * | --- | --- |
 * | create (`POST /organizational-units`) | `create-organizational-unit.ts` |
 * | update / rename / reparent | `update-organizational-unit.ts` |
 * | delete | `delete-organizational-unit.ts` |
 * | create from the directory screen | `../directory-sync/create-organizational-unit-from-tree.ts` |
 *
 * Why one tree-wide key and not a per-subtree lock: a reparent rewrites the
 * paths of an arbitrary subtree and its validity depends on ancestors and on
 * rows *outside* the moved subtree (cycle check, path availability). Picking the
 * "right" rows to lock per request is the same reasoning that already failed
 * here once. One key costs O(1) and the writes in question are rare admin
 * operations, not user traffic.
 *
 * Postgres releases the lock at COMMIT/ROLLBACK, so a crashed writer cannot
 * leave the tree locked — the failure mode of a session-level `pg_advisory_lock`
 * is impossible by construction. It is also why the lock is *never* retried: it
 * waits. A second writer waits for the first to commit and then works against
 * the committed state.
 *
 * **Lock order.** `delete` also takes the last-SuperAdmin lock
 * (`users/super-admin-invariant.ts`). The order there is fixed and documented:
 * SuperAdmin invariant first, hierarchy second. Nothing takes them in the
 * opposite order, so the pair cannot deadlock.
 */
export const organizationalUnitHierarchyLockKey = {
  namespace: 1_397_051_459,
  resource: 1,
} as const;

export async function lockOrganizationalUnitHierarchy(
  transaction: Prisma.TransactionClient,
): Promise<void> {
  await transaction.$executeRaw`SELECT pg_advisory_xact_lock(${organizationalUnitHierarchyLockKey.namespace}, ${organizationalUnitHierarchyLockKey.resource})`;
}
