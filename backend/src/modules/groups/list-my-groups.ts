import { createHash } from 'node:crypto';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AuthorizationContextLoader } from '../authorization/authorization-context.loader';
import { TicketAssignmentConfigurationLoader } from '../tickets/assignment/ticket-assignment-configuration.loader';
import { resolveEffectiveAutoAssignStrategy } from '../tickets/assignment/resolve-effective-auto-assign-strategy';
import type { AutoAssignStrategy } from '../../generated/prisma/enums';
import { groupListDefaultTake, groupListMaximumTake } from './groups.constants';
import { decodeGroupListCursor, encodeGroupListCursor } from './groups-list-cursor';
import { GroupsError } from './groups.error';
import type { ListMyGroupsQuery, MyGroupListPage, MyGroupResponse, MyGroupsScope } from './groups.types';

const myGroupSelect = {
  id: true,
  name: true,
  isFallback: true,
  autoAssignStrategy: true,
  organizationalUnit: { select: { id: true, name: true, ouPath: true } },
  _count: { select: { members: true } },
} as const;

const myGroupOrderBy = [
  { organizationalUnit: { ouPath: 'asc' } },
  { name: 'asc' },
  { id: 'asc' },
] as const;

/**
 * The groups a person belongs to, each with the auto-assign strategy that
 * actually applies to a ticket handed to it. Global auto-assign is loaded once;
 * a disabled global setting makes every group's `effectiveAutoAssign` NONE,
 * matching what ticket assignment does.
 *
 * W2.61 (`BA-groups-09`): `/mine` no longer widens silently for a SuperAdmin.
 * `scope` is part of the request (`membership` by default, `all` only for a
 * local SuperAdmin) and part of the response, and the read is a page: `all` is
 * the one variant whose size is not bounded by the caller's own memberships.
 */
export async function listMyGroups(
  prisma: PrismaService,
  authorizationContextLoader: AuthorizationContextLoader,
  configurationLoader: TicketAssignmentConfigurationLoader,
  actorUserId: string,
  query: ListMyGroupsQuery = {},
): Promise<MyGroupListPage> {
  const authContext = await authorizationContextLoader.loadBySubjectId(actorUserId);
  if (authContext === null) {
    throw new GroupsError('FORBIDDEN');
  }
  const scope: MyGroupsScope = query.scope ?? 'membership';
  if (scope === 'all' && !(authContext.isSuperAdmin && authContext.isLocalOnly)) {
    throw new GroupsError('FORBIDDEN');
  }
  const take = Math.min(
    groupListMaximumTake,
    Math.max(1, Math.trunc(query.take ?? groupListDefaultTake)),
  );
  const filterKey = createHash('sha256').update(`${actorUserId}:${scope}`).digest('hex');
  const cursor = decodeGroupListCursor(query.cursor, filterKey);
  const filterWhere =
    scope === 'all' ? {} : { members: { some: { userId: actorUserId } } };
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
  const configuration = await configurationLoader.load();
  const [total, groups] = await Promise.all([
    prisma.group.count({ where: filterWhere }),
    prisma.group.findMany({
      where: pageWhere,
      select: myGroupSelect,
      orderBy: [...myGroupOrderBy],
      take: take + 1,
    }),
  ]);
  const hasMore = groups.length > take;
  const page = hasMore ? groups.slice(0, take) : groups;
  const last = page.at(-1);
  const items: readonly MyGroupResponse[] = page.map((group) => ({
    id: group.id,
    name: group.name,
    organizationalUnit: {
      id: group.organizationalUnit.id,
      name: group.organizationalUnit.name,
      path: group.organizationalUnit.ouPath,
    },
    memberCount: group._count.members,
    effectiveAutoAssign: resolveEffectiveAutoAssignStrategy({
      configuration,
      // A group serves more than one service through routing rules, so its
      // own strategy is what "effective" can mean without a specific ticket;
      // the service level only applies once a ticket is actually routed.
      serviceStrategy: null,
      groupStrategy: group.autoAssignStrategy as AutoAssignStrategy,
    }),
    isFallback: group.isFallback,
  }));
  return {
    items,
    total,
    take,
    scope,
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
