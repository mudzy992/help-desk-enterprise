import { listMyGroups } from './list-my-groups';

jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

const configuration = {
  groupInboxEnabled: true,
  autoAssignEnabled: true,
  autoAssignStrategy: 'ROUND_ROBIN' as const,
};

function createPrismaStub(groups: readonly Record<string, unknown>[]) {
  const findMany = jest.fn(async ({ where }: { where?: unknown }) =>
    where === undefined
      ? groups
      : groups.filter((group) => group.__member === true),
  );
  return {
    group: { findMany, count: jest.fn(async () => groups.length) },
  };
}

const contexts: Record<string, unknown> = {
  agent: { subjectId: 'u-agent', isSuperAdmin: false, isLocalOnly: true },
  super: { subjectId: 'u-super', isSuperAdmin: true, isLocalOnly: true },
  // A SuperAdmin identity bound to a directory object is not local-only, so it
  // holds no local privilege at all (`superAdminNotLocalOnly`).
  directorySuper: { subjectId: 'u-dir', isSuperAdmin: true, isLocalOnly: false },
};

function createLoader(name: string) {
  return { loadBySubjectId: async () => contexts[name] ?? null };
}

const configLoader = { load: async () => configuration };

function memberGroup(id: string, name: string, path: string) {
  return {
    id,
    name,
    isFallback: false,
    autoAssignStrategy: 'NONE',
    organizationalUnit: { id: `ou-${id}`, name: path, ouPath: path },
    _count: { members: 1 },
    __member: true,
  };
}

describe('listMyGroups (W2.61)', () => {
  it('lists only groups the caller is a member of', async () => {
    const prisma = createPrismaStub([memberGroup('g-hr', 'HR', '/HR')]);
    const page = await listMyGroups(
      prisma as never,
      createLoader('agent') as never,
      configLoader as never,
      'u-agent',
    );
    expect(page.items).toEqual([
      {
        id: 'g-hr',
        name: 'HR',
        organizationalUnit: { id: 'ou-g-hr', name: '/HR', path: '/HR' },
        memberCount: 1,
        effectiveAutoAssign: 'ROUND_ROBIN',
        isFallback: false,
      },
    ]);
    expect(page.scope).toBe('membership');
    expect(page.total).toBe(1);
    expect(prisma.group.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { members: { some: { userId: 'u-agent' } } },
      }),
    );
  });

  it('reads a page, not the whole membership', async () => {
    const groups = Array.from({ length: 3 }, (_, index) =>
      memberGroup(`g-${index}`, `Group ${index}`, `/A`),
    );
    const prisma = createPrismaStub(groups);

    const page = await listMyGroups(
      prisma as never,
      createLoader('agent') as never,
      configLoader as never,
      'u-agent',
      { take: 2 },
    );

    expect(page.items).toHaveLength(2);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).not.toBeNull();
    // `total` is the count of the whole filter, not of the page.
    expect(page.total).toBe(3);
    expect(prisma.group.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 3 }),
    );
  });

  it('refuses `scope=all` for a caller who is not a local SuperAdmin', async () => {
    await expect(
      listMyGroups(
        createPrismaStub([]) as never,
        createLoader('agent') as never,
        configLoader as never,
        'u-agent',
        { scope: 'all' },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('gives a local SuperAdmin every group only when `scope=all` is asked for', async () => {
    const prisma = createPrismaStub([memberGroup('g-1', 'A', '/A')]);
    const page = await listMyGroups(
      prisma as never,
      createLoader('super') as never,
      configLoader as never,
      'u-super',
      { scope: 'all' },
    );
    expect(page.scope).toBe('all');
    expect(prisma.group.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: {} }),
    );
  });

  it('does not widen for a default request, even for a SuperAdmin', async () => {
    const prisma = createPrismaStub([memberGroup('g-1', 'A', '/A')]);
    const page = await listMyGroups(
      prisma as never,
      createLoader('super') as never,
      configLoader as never,
      'u-super',
    );
    expect(page.scope).toBe('membership');
    expect(prisma.group.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { members: { some: { userId: 'u-super' } } },
      }),
    );
  });

  it('rejects an `all` scope for a SuperAdmin identity that is not local', async () => {
    await expect(
      listMyGroups(
        createPrismaStub([]) as never,
        createLoader('directorySuper') as never,
        configLoader as never,
        'u-dir',
        { scope: 'all' },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it("reports each group's effective strategy: its own overrides the global one", async () => {
    const prisma = createPrismaStub([
      { ...memberGroup('g-own', 'Own', '/A'), autoAssignStrategy: 'LEAST_BUSY' },
      memberGroup('g-global', 'Global', '/A'),
    ]);
    const page = await listMyGroups(
      prisma as never,
      createLoader('agent') as never,
      configLoader as never,
      'u-agent',
    );
    expect(page.items.map((group) => group.effectiveAutoAssign)).toEqual([
      'LEAST_BUSY',
      'ROUND_ROBIN',
    ]);
  });

  it("turns off every group's effective strategy when auto-assign is disabled globally", async () => {
    const prisma = createPrismaStub([memberGroup('g-own', 'Own', '/A')]);
    const disabled = { ...configuration, autoAssignEnabled: false };
    const page = await listMyGroups(
      prisma as never,
      createLoader('agent') as never,
      { load: async () => disabled } as never,
      'u-agent',
    );
    expect(page.items[0]?.effectiveAutoAssign).toBe('NONE');
  });

  it('refuses a caller without an authorization context', async () => {
    await expect(
      listMyGroups(
        createPrismaStub([]) as never,
        createLoader('nobody') as never,
        configLoader as never,
        'u-nobody',
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
