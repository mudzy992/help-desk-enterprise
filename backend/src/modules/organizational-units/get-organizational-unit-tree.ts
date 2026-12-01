import { PrismaService } from '../../common/prisma/prisma.service';
import { assembleOrganizationalUnitTree } from './assemble-organizational-unit-tree';
import {
  assertTreeWithinBounds,
  organizationalUnitTreeReadLimit,
} from './assert-tree-within-bounds';
import { filterOrganizationalUnitTree } from './filter-organizational-unit-tree';
import type {
  OrganizationalUnitRecord,
  OrganizationalUnitTreeNodeResponse,
} from './organizational-unit.types';

/**
 * W2.9: `isVisible` is applied before assembly, so a scoped caller receives its
 * own subtree with the border unit as the root. Without a predicate the whole
 * topology is returned, which stays the behaviour for callers that do not hold
 * `organizationalUnit.manage`.
 */
export async function getOrganizationalUnitTree(
  prisma: PrismaService,
  isVisible?: (record: OrganizationalUnitRecord) => boolean,
): Promise<readonly OrganizationalUnitTreeNodeResponse[]> {
  // W2.63 (`BA-organizational-units-08`): one row past the bound decides the
  // refusal; the table is never read in full.
  const records = await prisma.organizationalUnit.findMany({
    orderBy: [{ ouPath: 'asc' }, { name: 'asc' }],
    take: organizationalUnitTreeReadLimit,
  });
  assertTreeWithinBounds(records.length);
  return assembleOrganizationalUnitTree(
    isVisible === undefined ? records : filterOrganizationalUnitTree(records, isVisible),
  );
}
