import { createHash } from 'node:crypto';
import { PrismaService } from '../../common/prisma/prisma.service';
import { groupMemberDefaultTake, groupMemberMaximumTake } from './groups.constants';
import { decodeGroupMemberCursor, encodeGroupMemberCursor } from './groups-list-cursor';
import { GroupsError } from './groups.error';
import type { GroupMemberListPage, ListGroupMembersQuery } from './groups.types';

const memberSelect = {
  id: true,
  userId: true,
  createdAt: true,
  user: { select: { displayName: true, email: true } },
} as const;

/**
 * W2.61 (`BA-groups-09`): the members of a group as their own page.
 *
 * The detail response keeps a bounded preview; this read is what a drawer uses
 * to walk the rest. Ordering is `(createdAt, id)` — membership creation order,
 * with the id as the tie-breaker — so a page boundary cannot repeat or skip a
 * member added while the operator scrolls.
 */
export async function listGroupMembers(
  prisma: PrismaService,
  groupId: string,
  query: ListGroupMembersQuery = {},
): Promise<GroupMemberListPage> {
  const take = Math.min(
    groupMemberMaximumTake,
    Math.max(1, Math.trunc(query.take ?? groupMemberDefaultTake)),
  );
  // The cursor is pinned to the group it was issued for.
  const filterKey = createHash('sha256').update(groupId).digest('hex');
  const cursor = decodeGroupMemberCursor(query.cursor, filterKey);
  const exists = await prisma.group.findUnique({
    where: { id: groupId },
    select: { id: true },
  });
  if (exists === null) {
    throw new GroupsError('NOT_FOUND');
  }
  const pageWhere =
    cursor === null
      ? { groupId }
      : {
          AND: [
            { groupId },
            {
              OR: [
                { createdAt: { gt: new Date(cursor.createdAt) } },
                { createdAt: new Date(cursor.createdAt), id: { gt: cursor.id } },
              ],
            },
          ],
        };
  const [total, records] = await Promise.all([
    prisma.groupMember.count({ where: { groupId } }),
    prisma.groupMember.findMany({
      where: pageWhere,
      select: memberSelect,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: take + 1,
    }),
  ]);
  const hasMore = records.length > take;
  const page = hasMore ? records.slice(0, take) : records;
  const last = page.at(-1);
  return {
    items: page.map((member) => ({
      id: member.id,
      userId: member.userId,
      displayName: member.user.displayName,
      email: member.user.email,
      createdAt: member.createdAt.toISOString(),
    })),
    total,
    take,
    cursor: query.cursor ?? null,
    nextCursor:
      hasMore && last !== undefined
        ? encodeGroupMemberCursor({
            createdAt: last.createdAt.toISOString(),
            id: last.id,
            filterKey,
          })
        : null,
    hasMore,
  };
}
