import type { PrismaService } from '../../common/prisma/prisma.service';
import { loadOrganizationalUnit } from './load-organizational-unit';
import { organizationalUnitLimits } from './organizational-unit.limits';
import {
  decodeOrganizationalUnitUserCursor,
  encodeOrganizationalUnitUserCursor,
  organizationalUnitUserFilterKey,
} from './organizational-unit-user-cursor';
import { organizationalUnitUserSelect } from './organizational-unit-user-select';
import type { OrganizationalUnitUserPageResponse } from './organizational-unit.types';
import { toOrganizationalUnitUserResponse } from './to-organizational-unit-user-response';

/**
 * W2.63 (`BA-organizational-units-08`): one page instead of every mapped user.
 *
 * `take` is clamped here as well as in the DTO, so an internal caller cannot ask
 * for more than a page either. `total` counts every user of the unit — the
 * cursor only moves the window, it does not narrow the count.
 */
export async function listOrganizationalUnitUsers(
  prisma: PrismaService,
  organizationalUnitId: string,
  input: { readonly take?: number; readonly cursor?: string } = {},
): Promise<OrganizationalUnitUserPageResponse> {
  await loadOrganizationalUnit(prisma, organizationalUnitId);
  const take = clampTake(input.take);
  const filterKey = organizationalUnitUserFilterKey(organizationalUnitId);
  const cursor = decodeOrganizationalUnitUserCursor(input.cursor, filterKey);
  const [users, total] = await Promise.all([
    prisma.user.findMany({
      where: {
        organizationalUnitId,
        ...(cursor === null
          ? {}
          : {
              // Keyset over the ordering key: the tuple strictly after the last
              // row of the previous page.
              OR: [
                { displayName: { gt: cursor.displayName } },
                { displayName: cursor.displayName, id: { gt: cursor.id } },
              ],
            }),
      },
      select: organizationalUnitUserSelect,
      orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
      // One row past the page decides `hasMore` without a second count query.
      take: take + 1,
    }),
    prisma.user.count({ where: { organizationalUnitId } }),
  ]);
  const hasMore = users.length > take;
  const items = (hasMore ? users.slice(0, take) : users).map(toOrganizationalUnitUserResponse);
  const last = items.at(-1);
  return {
    items,
    total,
    hasMore,
    nextCursor:
      hasMore && last !== undefined
        ? encodeOrganizationalUnitUserCursor({
            displayName: last.displayName,
            id: last.id,
            filterKey,
          })
        : null,
  };
}

export function clampTake(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return organizationalUnitLimits.userListDefaultTake;
  }
  return Math.min(
    Math.max(1, Math.trunc(requested)),
    organizationalUnitLimits.userListMaximumTake,
  );
}
