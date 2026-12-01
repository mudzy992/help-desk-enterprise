import { PrismaService } from '../../common/prisma/prisma.service';
import { groupListDefaultTake, groupListMaximumTake } from './groups.constants';
import {
  decodeGroupListCursor,
  encodeGroupListCursor,
  groupListFilterKey,
} from './groups-list-cursor';
import type { GroupListPage, GroupListItemResponse, ListGroupsQuery } from './groups.types';
import type { GroupListScope } from './resolve-group-list-scope';
import { toGroupListItemResponse } from './to-group-response';

const listSelect = {
  id: true,
  name: true,
  key: true,
  organizationalUnitId: true,
  isFallback: true,
  isProblemGroup: true,
  isCabGroup: true,
  createdAt: true,
  updatedAt: true,
  organizationalUnit: { select: { ouPath: true } },
  _count: { select: { members: true } },
} as const;

/*
  W2.61 (`BA-groups-09`): the ordering key *is* the pagination key —
  `(ouPath, name, id)`. `id` only breaks ties, so two groups with the same name
  in the same unit can never trade places between two pages.
*/
const listOrderBy = [
  { organizationalUnit: { ouPath: 'asc' } },
  { name: 'asc' },
  { id: 'asc' },
] as const;

export function clampGroupListTake(take: number | undefined): number {
  return Math.min(groupListMaximumTake, Math.max(1, Math.trunc(take ?? groupListDefaultTake)));
}

export async function listGroups(
  prisma: PrismaService,
  query: ListGroupsQuery = {},
  scope: GroupListScope = { unrestricted: true, organizationalUnitIds: null },
): Promise<GroupListPage> {
  const take = clampGroupListTake(query.take);
  const filterKey = groupListFilterKey({
    organizationalUnitId: query.organizationalUnitId ?? null,
    scopeUnitIds: scope.organizationalUnitIds,
  });
  const cursor = decodeGroupListCursor(query.cursor, filterKey);
  /*
    The scope arrives as unit ids, so PostgreSQL does the filtering and a row
    outside the caller's subtree is never read, let alone returned. The
    requested unit and the scope are the same column, so an empty intersection
    has to stay empty instead of one filter silently replacing the other.
  */
  const scopeUnitIds =
    scope.unrestricted || scope.organizationalUnitIds === null
      ? null
      : scope.organizationalUnitIds;
  const requestedUnitId = query.organizationalUnitId ?? null;
  const unitFilter =
    requestedUnitId === null
      ? scopeUnitIds === null
        ? {}
        : { organizationalUnitId: { in: [...scopeUnitIds] } }
      : scopeUnitIds !== null && !scopeUnitIds.includes(requestedUnitId)
        ? { organizationalUnitId: { in: [] as string[] } }
        : { organizationalUnitId: requestedUnitId };
  const filterWhere = { ...unitFilter };
  const pageWhere =
    cursor === null
      ? filterWhere
      : {
          AND: [
            filterWhere,
            {
              OR: [
                { organizationalUnit: { is: { ouPath: { gt: cursor.path } } } },
                {
                  organizationalUnit: { is: { ouPath: cursor.path } },
                  name: { gt: cursor.name },
                },
                {
                  organizationalUnit: { is: { ouPath: cursor.path } },
                  name: cursor.name,
                  id: { gt: cursor.id },
                },
              ],
            },
          ],
        };
  const [total, records] = await Promise.all([
    prisma.group.count({ where: filterWhere }),
    prisma.group.findMany({
      where: pageWhere,
      select: listSelect,
      orderBy: [...listOrderBy],
      // One extra row answers `hasMore` without a second query, and is dropped
      // before it reaches the response.
      take: take + 1,
    }),
  ]);
  const hasMore = records.length > take;
  const page = hasMore ? records.slice(0, take) : records;
  const items: readonly GroupListItemResponse[] = page.map((group) =>
    toGroupListItemResponse(group),
  );
  const last = page.at(-1);
  return {
    items,
    total,
    take,
    cursor: query.cursor ?? null,
    nextCursor:
      hasMore && last !== undefined
        ? encodeGroupListCursor({
            path: last.organizationalUnit.ouPath,
            name: last.name,
            id: last.id,
            filterKey,
          })
        : null,
    hasMore,
  };
}
