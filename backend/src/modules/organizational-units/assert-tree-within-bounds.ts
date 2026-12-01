import { OrganizationalUnitError } from './organizational-unit.error';
import { organizationalUnitLimits } from './organizational-unit.limits';

/**
 * W2.63 (`BA-organizational-units-08`): the tree read is bounded by its query,
 * not by the tenant's size.
 *
 * Every reader asks for `maximumTreeNodes + 1` rows, so an oversized tree costs
 * one extra row and then one named refusal — it never materializes the whole
 * table in memory, and it never spends stack depth on a cycle that a damaged row
 * could introduce.
 */
export const organizationalUnitTreeReadLimit = organizationalUnitLimits.maximumTreeNodes + 1;

export function assertTreeWithinBounds(rowCount: number): void {
  if (rowCount > organizationalUnitLimits.maximumTreeNodes) {
    throw new OrganizationalUnitError('TREE_TOO_LARGE');
  }
}
