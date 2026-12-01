/* eslint-disable @typescript-eslint/no-explicit-any -- the fake Prisma client mirrors the delegates
   the plan writes through; re-declaring every generated Prisma input type here would add no safety. */
jest.mock('../../../common/cache/scope-catalog-cache', () => ({
  invalidateOrganizationalUnitScopeCache: jest.fn(),
  // W2.11: the plan bumps the shared catalogue revision when it writes units.
  bumpOrganizationalUnitCatalogRevision: jest.fn().mockResolvedValue(undefined),
}));

import { applyDirectorySyncPlan } from './apply-directory-sync-plan';
import { bumpOrganizationalUnitCatalogRevision } from '../../../common/cache/scope-catalog-cache';
import type { DirectorySyncPlan } from './directory-sync-plan.types';
import { organizationalUnitHierarchyLockKey } from '../../organizational-units/organizational-unit-hierarchy-lock';

function emptyPlan(overrides: Partial<DirectorySyncPlan> = {}): DirectorySyncPlan {
  return {
    organizationalUnits: { create: [], update: [] },
    users: { create: [], update: [], reactivate: [], deactivate: [], unchanged: 0 },
    roles: { grant: [], revoke: [] },
    exceptions: [],
    unitCounts: [],
    safeguard: { activeManagedUsers: 0, deactivations: 0, percent: 0, limitPercent: 10, tripped: false },
    totals: { directoryUsers: 0, directoryUnits: 0 },
    ...overrides,
  };
}

function createPrisma() {
  const prisma: Record<string, any> = {
    organizationalUnit: {
      findUnique: jest.fn().mockResolvedValue({ id: 'ou-1' }),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn(),
    },
    // W2.11: a created/updated unit bumps the shared catalogue revision.
    organizationalUnitCatalogRevision: {
      upsert: jest.fn().mockResolvedValue({ revision: 1n }),
    },
    role: { upsert: jest.fn().mockResolvedValue({ id: 'role-user' }) },
    user: {
      create: jest.fn().mockResolvedValue({ id: 'new-user' }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn(),
    },
    userRole: {
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  // W2.59: each unit write runs in its own transaction under the tree-wide
  // hierarchy lock, so the double has to carry both the lock statement and the
  // transaction wrapper. The wrapper runs the callback against the same doubles,
  // which keeps the row-by-row failure accounting visible to the test.
  prisma.$executeRaw = jest.fn().mockResolvedValue(0);
  prisma.$transaction = jest.fn(async (run: (client: unknown) => Promise<unknown>) =>
    run(prisma),
  );
  return prisma;
}

describe('applyDirectorySyncPlan (paket 1.8)', () => {
  it('guards every user write against local accounts and revokes sessions of deactivated users', async () => {
    const prisma = createPrisma();
    const hooks = { invalidateUsers: jest.fn(), revokeSessions: jest.fn() };
    const result = await applyDirectorySyncPlan(
      prisma as never,
      emptyPlan({
        users: {
          create: [],
          update: [],
          reactivate: [],
          deactivate: [{ userId: 'u1', email: 'a@x', displayName: 'A', reason: 'missing' }],
          unchanged: 0,
        },
        roles: { grant: [], revoke: [{ userRoleId: 'ur-1', userId: 'u1', email: 'a@x', roleKey: 'SUPER_ADMIN' }] },
      }),
      hooks,
      new Date('2026-10-03T00:00:00Z'),
    );
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: 'u1', isLocalOnly: false, isActive: true },
      data: expect.objectContaining({ isActive: false }),
    });
    // The revoke filter pins ADMIN/AGENT: a SUPER_ADMIN row can never match.
    expect(prisma.userRole.deleteMany).toHaveBeenCalledWith({
      where: { id: 'ur-1', role: { key: { in: ['ADMIN', 'AGENT'] } } },
    });
    expect(hooks.revokeSessions).toHaveBeenCalledWith(['u1']);
    expect(hooks.invalidateUsers).toHaveBeenCalledWith(['u1']);
    expect(result.usersDeactivated).toBe(1);
  });

  beforeEach(() => {
    jest.mocked(bumpOrganizationalUnitCatalogRevision).mockClear();
  });

  it('takes the tree-wide hierarchy lock around every unit write (W2.59)', async () => {
    const prisma = createPrisma();
    const hooks = { invalidateUsers: jest.fn(), revokeSessions: jest.fn() };

    const result = await applyDirectorySyncPlan(
      prisma as never,
      emptyPlan({
        organizationalUnits: {
          create: [
            {
              distinguishedName: 'OU=Novi,OU=Korisnici,DC=example,DC=com',
              path: '/Korisnici/Novi',
              name: 'Novi',
              type: 'BRANCH',
              parentPath: '/Korisnici',
            },
          ],
          update: [
            {
              id: 'ou-it',
              distinguishedName: 'OU=IT,OU=Korisnici,DC=example,DC=com',
              path: '/Korisnici/IT-New',
              name: 'IT New',
              type: 'BRANCH',
              parentPath: '/Korisnici',
              changes: ['path', 'name'],
            },
          ],
        },
      }),
      hooks,
      new Date('2026-10-03T00:00:00Z'),
    );

    expect(result.failures).toEqual([]);
    // One lock per unit write, taken inside that unit's own transaction.
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
    expect(prisma.$executeRaw.mock.calls[0]?.[1]).toBe(
      organizationalUnitHierarchyLockKey.namespace,
    );
    expect(prisma.$executeRaw.mock.calls[0]?.[2]).toBe(
      organizationalUnitHierarchyLockKey.resource,
    );
    // The lock precedes the row it protects, for both create and update.
    expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.organizationalUnit.create.mock.invocationCallOrder[0]!,
    );
    expect(prisma.$executeRaw.mock.invocationCallOrder[1]).toBeLessThan(
      prisma.organizationalUnit.update.mock.invocationCallOrder[0]!,
    );
  });

  it('invalidates principals assigned to directory units that are updated', async () => {
    const prisma = createPrisma();
    prisma.userRole.findMany.mockResolvedValue([
      { userId: 'role-holder-a' },
      { userId: 'role-holder-b' },
      { userId: 'role-holder-a' },
    ]);
    const hooks = { invalidateUsers: jest.fn(), revokeSessions: jest.fn() };

    await applyDirectorySyncPlan(
      prisma as never,
      emptyPlan({
        organizationalUnits: {
          create: [],
          update: [
            {
              id: 'ou-it',
              distinguishedName: 'OU=IT,OU=Korisnici,DC=example,DC=com',
              path: '/Korisnici/IT-New',
              name: 'IT New',
              type: 'BRANCH',
              parentPath: '/Korisnici',
              changes: ['path', 'name'],
            },
          ],
        },
      }),
      hooks,
      new Date('2026-10-03T00:00:00Z'),
    );

    expect(prisma.userRole.findMany).toHaveBeenCalledWith({
      where: { organizationalUnitId: { in: ['ou-it'] } },
      select: { userId: true },
      distinct: ['userId'],
    });
    expect(hooks.invalidateUsers).toHaveBeenCalledTimes(1);
    expect(hooks.invalidateUsers).toHaveBeenCalledWith([
      'role-holder-a',
      'role-holder-b',
    ]);
    // W2.11: an updated `ouPath` is a topology write for every instance.
    expect(bumpOrganizationalUnitCatalogRevision).toHaveBeenCalledTimes(1);
  });

  it('invalidates OU role holders when an update reports an error after commit', async () => {
    const prisma = createPrisma();
    prisma.userRole.findMany.mockResolvedValue([{ userId: 'ou-holder' }]);
    let committed = false;
    prisma.organizationalUnit.update.mockImplementation(async () => {
      committed = true;
      throw new Error('connection lost after commit');
    });
    const hooks = { invalidateUsers: jest.fn(), revokeSessions: jest.fn() };

    const result = await applyDirectorySyncPlan(
      prisma as never,
      emptyPlan({
        organizationalUnits: {
          create: [],
          update: [
            {
              id: 'ou-it',
              distinguishedName: 'OU=IT,DC=example,DC=com',
              path: '/IT-New',
              name: 'IT New',
              type: 'BRANCH',
              parentPath: null,
              changes: ['path'],
            },
          ],
        },
      }),
      hooks,
      new Date('2026-10-03T00:00:00Z'),
    );

    expect(committed).toBe(true);
    expect(result.failures).toContainEqual({
      step: 'unit.update',
      email: null,
      path: '/IT-New',
    });
    expect(hooks.invalidateUsers).toHaveBeenCalledWith(['ou-holder']);
  });

  it('invalidates existing user updates whose response was lost after commit', async () => {
    const prisma = createPrisma();
    let committed = false;
    prisma.user.updateMany.mockImplementationOnce(async () => {
      committed = true;
      throw new Error('connection lost after commit');
    });
    const hooks = { invalidateUsers: jest.fn(), revokeSessions: jest.fn() };

    const result = await applyDirectorySyncPlan(
      prisma as never,
      emptyPlan({
        users: {
          create: [],
          update: [
            {
              userId: 'existing-user',
              guid: 'directory-guid',
              email: 'user@example.com',
              displayName: 'User',
              distinguishedName: 'CN=User,DC=example,DC=com',
              company: null,
              department: null,
              ouPath: null,
              changes: ['displayName'],
            },
          ],
          reactivate: [],
          deactivate: [],
          unchanged: 0,
        },
      }),
      hooks,
      new Date('2026-10-03T00:00:00Z'),
    );

    expect(committed).toBe(true);
    expect(result.failures).toContainEqual({
      step: 'user.update',
      email: 'user@example.com',
      path: null,
    });
    expect(hooks.invalidateUsers).toHaveBeenCalledWith(['existing-user']);
  });

  it('invalidates directory changes even when session revocation fails', async () => {
    const prisma = createPrisma();
    const hooks = {
      invalidateUsers: jest.fn(),
      revokeSessions: jest.fn().mockRejectedValue(new Error('revoke unavailable')),
    };

    await expect(
      applyDirectorySyncPlan(
        prisma as never,
        emptyPlan({
          users: {
            create: [],
            update: [],
            reactivate: [],
            deactivate: [
              { userId: 'u1', email: 'a@x', displayName: 'A', reason: 'missing' },
            ],
            unchanged: 0,
          },
        }),
        hooks,
        new Date('2026-10-03T00:00:00Z'),
      ),
    ).rejects.toThrow('revoke unavailable');

    expect(hooks.invalidateUsers).toHaveBeenCalledWith(['u1']);
  });

  it('records a failing row and continues with the rest', async () => {
    const prisma = createPrisma();
    prisma.user.create
      .mockRejectedValueOnce(new Error('unique'))
      .mockResolvedValueOnce({ id: 'u-b' });
    const user = (email: string) => ({
      guid: email, email, displayName: email, distinguishedName: `CN=${email}`,
      company: null, department: null, ouPath: '/Korisnici',
    });
    const result = await applyDirectorySyncPlan(
      prisma as never,
      emptyPlan({ users: { create: [user('a@x'), user('b@x')], update: [], reactivate: [], deactivate: [], unchanged: 0 } }),
      { invalidateUsers: jest.fn(), revokeSessions: jest.fn() },
      new Date(),
    );
    expect(result.usersCreated).toBe(1);
    expect(result.failures).toEqual([{ step: 'user.create', email: 'a@x', path: '/Korisnici' }]);
  });
});
