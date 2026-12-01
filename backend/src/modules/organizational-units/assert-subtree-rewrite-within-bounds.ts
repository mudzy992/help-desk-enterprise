import { OrganizationalUnitError } from './organizational-unit.error';
import { organizationalUnitLimits } from './organizational-unit.limits';

/**
 * W2.63 (`BA-organizational-units-08`): a rename/reparent rewrites `ouPath` and
 * the distinguished name of every descendant, one row at a time, inside the
 * tree-wide hierarchy lock. The cost is therefore linear in the subtree and
 * every other hierarchy writer waits behind it.
 *
 * The guard refuses a subtree above `maximumSubtreeRewriteNodes` **before** the
 * transaction opens, so an oversized move costs one read and one 409 instead of a
 * lock that is held for a write of unknown length. Refusing is also the honest
 * answer for the operator: the same edit split into smaller moves (or done on a
 * quieter tree) is the supported path.
 */
export function assertSubtreeRewriteWithinBounds(descendantCount: number): void {
  if (descendantCount > organizationalUnitLimits.maximumSubtreeRewriteNodes) {
    throw new OrganizationalUnitError('SUBTREE_TOO_LARGE');
  }
}
