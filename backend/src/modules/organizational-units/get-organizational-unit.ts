import { PrismaService } from '../../common/prisma/prisma.service';
import { loadOrganizationalUnit } from './load-organizational-unit';
import { organizationalUnitLimits } from './organizational-unit.limits';
import { organizationalUnitUserSelect } from './organizational-unit-user-select';
import type { OrganizationalUnitDetailResponse } from './organizational-unit.types';
import { toOrganizationalUnitResponse } from './to-organizational-unit-response';
import { toOrganizationalUnitUserResponse } from './to-organizational-unit-user-response';

export async function getOrganizationalUnit(
  prisma: PrismaService,
  organizationalUnitId: string,
): Promise<OrganizationalUnitDetailResponse> {
  const record = await loadOrganizationalUnit(prisma, organizationalUnitId);
  // W2.63 (`BA-organizational-units-08`): the detail carries a preview plus the
  // true count, so its size no longer grows with the number of mapped users.
  const [children, users, userCount] = await Promise.all([
    prisma.organizationalUnit.findMany({
      where: { parentId: organizationalUnitId },
      orderBy: { name: 'asc' },
    }),
    prisma.user.findMany({
      where: { organizationalUnitId },
      select: organizationalUnitUserSelect,
      orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
      take: organizationalUnitLimits.detailUserPreview,
    }),
    prisma.user.count({ where: { organizationalUnitId } }),
  ]);
  return {
    ...toOrganizationalUnitResponse(record),
    children: children.map(toOrganizationalUnitResponse),
    users: users.map(toOrganizationalUnitUserResponse),
    userCount,
  };
}
