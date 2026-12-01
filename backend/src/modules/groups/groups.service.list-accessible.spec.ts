import { BadRequestException } from '@nestjs/common';
import { authorizationRoleKeys, permissionKeys } from '../authorization/authorization.constants';
import {
  createTestAssignment,
  createTestAuthorizationContext,
} from '../authorization/create-test-authorization-context';
import { GroupsService } from './groups.service';

jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

const now = new Date('2026-10-07T00:00:00.000Z');

function group(id: string, organizationalUnitId: string, path: string) {
  return {
    id,
    name: `Group ${id}`,
    key: `group-${id}`,
    organizationalUnitId,
    isFallback: false,
    isProblemGroup: false,
    isCabGroup: false,
    createdAt: now,
    updatedAt: now,
    organizationalUnit: { ouPath: path },
    _count: { members: 0 },
  };
}

const units = [
  { id: '1d1e1a1f-0000-4000-8000-0000000000a1', ouPath: '/A' },
  { id: '1d1e1a1f-0000-4000-8000-0000000000a2', ouPath: '/A/Team' },
  { id: '1d1e1a1f-0000-4000-8000-0000000000b1', ouPath: '/B/Team' },
];

function createService(options: {
  assignments: Parameters<typeof createTestAuthorizationContext>[0] extends infer O
    ? O extends { assignments?: infer A }
      ? A
      : never
    : never;
  isSuperAdmin?: boolean;
  isLocalOnly?: boolean;
}) {
  const authorizationContextLoader = {
    loadBySubjectId: jest.fn(async () =>
      createTestAuthorizationContext({
        assignments: options.assignments,
        isSuperAdmin: options.isSuperAdmin ?? false,
        isLocalOnly: options.isLocalOnly ?? true,
      }),
    ),
  };
  const rows = [group('a', units[0]!.id, '/A'), group('b', units[2]!.id, '/B/Team')];
  /*
    The double honours the filter, so "no units in scope" has to produce an
    empty page instead of the assertions merely agreeing with the query shape.
  */
  const applyWhere = (where?: { readonly organizationalUnitId?: unknown }) => {
    const filter = where?.organizationalUnitId;
    if (filter === undefined) return rows;
    if (typeof filter === 'string') {
      return rows.filter((row) => row.organizationalUnitId === filter);
    }
    const inValues = (filter as { readonly in?: readonly string[] }).in ?? [];
    return rows.filter((row) => inValues.includes(row.organizationalUnitId));
  };
  const prisma = {
    organizationalUnit: { findMany: jest.fn(async () => units) },
    group: {
      findMany: jest.fn(
        async ({ where, take }: { where?: { organizationalUnitId?: unknown }; take?: number }) => {
          const matched = applyWhere(where);
          return take === undefined ? matched : matched.slice(0, take);
        },
      ),
      count: jest.fn(async ({ where }: { where?: { organizationalUnitId?: unknown } }) =>
        applyWhere(where).length,
      ),
    },
  };
  const service = new GroupsService(
    prisma as never,
    authorizationContextLoader as never,
    {} as never,
  );
  return { service, prisma };
}

describe('GroupsService.listAccessible (W2.61 scope pushdown)', () => {
  it('filters an OU-scoped admin to the units the decision actually allows', async () => {
    const { service, prisma } = createService({
      assignments: [
        createTestAssignment({
          roleKey: authorizationRoleKeys.admin,
          permissionKeys: [permissionKeys.groupManage],
          organizationalUnitId: units[0]!.id,
          organizationalUnitPath: '/A',
        }),
      ],
    });

    const page = await service.listAccessible({}, 'scoped-admin');

    // `/A` covers `/A` and `/A/Team`, never `/B/Team`.
    expect(prisma.group.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationalUnitId: { in: [units[0]!.id, units[1]!.id] },
        }),
      }),
    );
    // The count uses the same filter, so `total` cannot report rows the page
    // was not allowed to read.
    expect(prisma.group.count).toHaveBeenCalledWith({
      where: { organizationalUnitId: { in: [units[0]!.id, units[1]!.id] } },
    });
    // One of the two seeded groups lives in `/B/Team`, so it is neither counted
    // nor returned — the total is scoped, not a table-wide number.
    expect(page.total).toBe(1);
    expect(page.items.map((item) => item.id)).toEqual(['a']);
  });

  it('leaves the collection unrestricted for an unscoped group.manage grant', async () => {
    const { service, prisma } = createService({
      assignments: [
        createTestAssignment({
          roleKey: authorizationRoleKeys.admin,
          permissionKeys: [permissionKeys.groupManage],
        }),
      ],
    });

    await service.listAccessible({}, 'global-admin');

    // No unit filter at all — and no scan of the unit table either.
    expect(prisma.group.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: {} }),
    );
    expect(prisma.organizationalUnit.findMany).not.toHaveBeenCalled();
  });

  it('does not widen for a service-scoped grant and never loads a group', async () => {
    const { service, prisma } = createService({
      assignments: [
        createTestAssignment({
          roleKey: authorizationRoleKeys.admin,
          permissionKeys: [permissionKeys.groupManage],
          serviceId: 'service-a',
        }),
      ],
    });

    const page = await service.listAccessible({}, 'service-scoped-admin');

    expect(page.items).toEqual([]);
    expect(prisma.group.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationalUnitId: { in: [] } } }),
    );
  });

  it('treats an unfiltered page as empty when the requested unit is outside the scope', async () => {
    const { service, prisma } = createService({
      assignments: [
        createTestAssignment({
          roleKey: authorizationRoleKeys.admin,
          permissionKeys: [permissionKeys.groupManage],
          organizationalUnitId: units[0]!.id,
          organizationalUnitPath: '/A',
        }),
      ],
    });

    await service.listAccessible({ organizationalUnitId: units[2]!.id }, 'scoped-admin');

    expect(prisma.group.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationalUnitId: { in: [] } } }),
    );
  });

  it('keeps the requested unit when it is inside the scope', async () => {
    const { service, prisma } = createService({
      assignments: [
        createTestAssignment({
          roleKey: authorizationRoleKeys.admin,
          permissionKeys: [permissionKeys.groupManage],
          organizationalUnitId: units[0]!.id,
          organizationalUnitPath: '/A',
        }),
      ],
    });

    await service.listAccessible({ organizationalUnitId: units[1]!.id }, 'scoped-admin');

    expect(prisma.group.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationalUnitId: units[1]!.id } }),
    );
  });

  it('gives a local SuperAdmin the whole table without a unit scan', async () => {
    const { service, prisma } = createService({
      assignments: [],
      isSuperAdmin: true,
      isLocalOnly: true,
    });

    await service.listAccessible({}, 'super');

    expect(prisma.group.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: {} }),
    );
    expect(prisma.organizationalUnit.findMany).not.toHaveBeenCalled();
  });

  it('shows nothing to a SuperAdmin identity that is not local', async () => {
    const { service, prisma } = createService({
      assignments: [],
      isSuperAdmin: true,
      isLocalOnly: false,
    });

    const page = await service.listAccessible({}, 'directory-super');

    expect(page.items).toEqual([]);
    expect(prisma.group.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationalUnitId: { in: [] } } }),
    );
  });

  it('rejects a cursor minted for a different scope', async () => {
    const { service } = createService({
      assignments: [
        createTestAssignment({
          roleKey: authorizationRoleKeys.admin,
          permissionKeys: [permissionKeys.groupManage],
        }),
      ],
    });
    const scoped = createService({
      assignments: [
        createTestAssignment({
          roleKey: authorizationRoleKeys.admin,
          permissionKeys: [permissionKeys.groupManage],
          organizationalUnitId: units[0]!.id,
          organizationalUnitPath: '/A',
        }),
      ],
    });
    const unrestrictedPage = await service.listAccessible({ take: 1 }, 'global-admin');
    const cursor = unrestrictedPage.nextCursor ?? 'cursor-from-another-scope';

    await expect(
      scoped.service.listAccessible({ cursor }, 'scoped-admin'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
