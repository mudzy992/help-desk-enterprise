import { BadRequestException } from '@nestjs/common';
import {
  decodeGroupListCursor,
  encodeGroupListCursor,
  groupListFilterKey,
} from './groups-list-cursor';
import { listGroupMembers } from './list-group-members';
import { listGroups } from './list-groups';

jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

const now = new Date('2026-10-07T00:00:00.000Z');

function row(id: string, name: string, path: string, unitId = `ou-${path}`) {
  return {
    id,
    name,
    key: `key-${id}`,
    organizationalUnitId: unitId,
    isFallback: false,
    isProblemGroup: false,
    isCabGroup: false,
    createdAt: now,
    updatedAt: now,
    organizationalUnit: { ouPath: path },
    _count: { members: 0 },
  };
}

type Row = ReturnType<typeof row>;

/**
 * A double that actually pages: it applies the requested `take`, and honours the
 * keyset predicate the way the database would (strictly after the cursor row in
 * `(ouPath, name, id)` order).
 */
function createGroupPrisma(all: readonly Row[]) {
  const ordered = [...all].sort((left, right) => {
    const byPath = left.organizationalUnit.ouPath.localeCompare(right.organizationalUnit.ouPath);
    if (byPath !== 0) return byPath;
    const byName = left.name.localeCompare(right.name);
    return byName !== 0 ? byName : left.id.localeCompare(right.id);
  });
  const position = (candidate: {
    readonly path: string;
    readonly name: string;
    readonly id: string;
  }) =>
    ordered.findIndex(
      (entry) =>
        entry.organizationalUnit.ouPath === candidate.path &&
        entry.name === candidate.name &&
        entry.id === candidate.id,
    );
  const applyKeyset = (where?: unknown) => {
    const and = (where as { AND?: readonly unknown[] } | undefined)?.AND;
    if (and === undefined) return ordered;
    const keyset = and[1];
    return ordered.filter((entry) => {
      const or = (keyset as { OR: readonly Record<string, unknown>[] }).OR;
      return or.some((branch) => {
        const relation = (branch.organizationalUnit as
          | { is?: { ouPath?: { gt?: string } | string } }
          | undefined)?.is?.ouPath;
        if (typeof relation === 'object' && relation?.gt !== undefined) {
          return entry.organizationalUnit.ouPath > relation.gt;
        }
        if (relation !== entry.organizationalUnit.ouPath) return false;
        const name = branch.name as { gt?: string } | string | undefined;
        if (typeof name === 'object' && name?.gt !== undefined) {
          return entry.name > name.gt;
        }
        if (name !== entry.name) return false;
        const id = branch.id as { gt?: string } | undefined;
        return id?.gt === undefined ? true : entry.id > id.gt;
      });
    });
  };
  return {
    group: {
      count: jest.fn(async () => ordered.length),
      findMany: jest.fn(async ({ where, take }: { where?: unknown; take?: number }) => {
        const matched = applyKeyset(where);
        return take === undefined ? matched : matched.slice(0, take);
      }),
    },
    ordered,
    /** Test helper: the cursor a page would be resumed from. */
    position,
  };
}

describe('listGroups page contract (W2.61)', () => {
  const seeded = [
    row('g1', 'Alpha', '/A'),
    row('g2', 'Beta', '/A'),
    row('g3', 'Gamma', '/B'),
    row('g4', 'Delta', '/B'),
  ];

  it('reads one bounded page plus one probe row, and reports the true total', async () => {
    const prisma = createGroupPrisma(seeded);

    const page = await listGroups(prisma as never, { take: 2 });

    expect(page.items.map((item) => item.id)).toEqual(['g1', 'g2']);
    expect(page.total).toBe(4);
    expect(page.hasMore).toBe(true);
    expect(page.take).toBe(2);
    expect(prisma.group.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 3 }),
    );
  });

  it('walks every row exactly once across pages, in database order', async () => {
    const prisma = createGroupPrisma(seeded);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let pageNumber = 0; pageNumber < 10; pageNumber += 1) {
      const page = await listGroups(prisma as never, { take: 1, cursor });
      seen.push(...page.items.map((item) => item.id));
      if (!page.hasMore) break;
      cursor = page.nextCursor ?? undefined;
    }
    // `/A` before `/B`, and alphabetical inside a unit (`Delta` before `Gamma`).
    expect(seen).toEqual(['g1', 'g2', 'g4', 'g3']);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('clamps the page size to the module ceiling', async () => {
    const prisma = createGroupPrisma(seeded);
    const page = await listGroups(prisma as never, { take: 5_000 });
    expect(page.take).toBe(100);
    expect(prisma.group.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 101 }),
    );
  });

  it('rejects a forged or unparsable cursor', async () => {
    const prisma = createGroupPrisma(seeded);
    await expect(listGroups(prisma as never, { cursor: 'not-a-cursor' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('pins a cursor to the filters it was issued under', () => {
    const filterKey = groupListFilterKey({
      organizationalUnitId: null,
      scopeUnitIds: ['ou-b'],
    });
    const cursor = encodeGroupListCursor({
      path: '/A',
      name: 'Alpha',
      id: 'g1',
      filterKey,
    });

    expect(decodeGroupListCursor(cursor, filterKey)).toMatchObject({ id: 'g1', path: '/A' });
    // Same bytes, different scope: refused rather than replayed.
    expect(() =>
      decodeGroupListCursor(cursor, groupListFilterKey({ organizationalUnitId: null, scopeUnitIds: null })),
    ).toThrow(BadRequestException);
  });

  it('sorts the scope ids into the filter key, so the same scope always matches', () => {
    expect(
      groupListFilterKey({ organizationalUnitId: null, scopeUnitIds: ['b', 'a', 'b'] }),
    ).toBe(groupListFilterKey({ organizationalUnitId: null, scopeUnitIds: ['a', 'b'] }));
  });
});

describe('listGroupMembers page contract (W2.61)', () => {
  const members = Array.from({ length: 3 }, (_, index) => ({
    id: `m${index}`,
    userId: `u${index}`,
    createdAt: new Date(now.getTime() + index * 1_000),
    user: { displayName: `User ${index}`, email: `u${index}@example.com` },
  }));

  function createMemberPrisma(exists = true) {
    return {
      group: { findUnique: jest.fn(async () => (exists ? { id: 'g1' } : null)) },
      groupMember: {
        count: jest.fn(async () => members.length),
        findMany: jest.fn(async ({ where, take }: { where?: unknown; take?: number }) => {
          const and = (where as { AND?: readonly unknown[] } | undefined)?.AND;
          const cursor = and?.[1] as
            | { OR?: readonly Record<string, unknown>[] }
            | undefined;
          const matched =
            cursor?.OR === undefined
              ? members
              : members.filter((member) =>
                  cursor.OR!.some((branch) => {
                    const createdAt = branch.createdAt as Date | { gt?: Date } | undefined;
                    if (createdAt instanceof Date && typeof branch.id === 'object') {
                      const gt = createdAt as Date;
                      return member.createdAt.getTime() > gt.getTime();
                    }
                    if (createdAt instanceof Date) {
                      const id = branch.id as { gt?: string } | undefined;
                      return (
                        member.createdAt.getTime() === createdAt.getTime() &&
                        (id?.gt === undefined || member.id > id.gt)
                      );
                    }
                    return false;
                  }),
                );
          return take === undefined ? matched : matched.slice(0, take);
        }),
      },
    };
  }

  it('pages members in creation order and reports the group-wide total', async () => {
    const prisma = createMemberPrisma();
    const page = await listGroupMembers(prisma as never, 'g1', { take: 2 });

    expect(page.items.map((item) => item.id)).toEqual(['m0', 'm1']);
    expect(page.total).toBe(3);
    expect(page.hasMore).toBe(true);
    expect(prisma.groupMember.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 3, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    );
  });

  it('resumes exactly after the last member of the previous page', async () => {
    const prisma = createMemberPrisma();
    const first = await listGroupMembers(prisma as never, 'g1', { take: 2 });
    const second = await listGroupMembers(prisma as never, 'g1', {
      take: 2,
      cursor: first.nextCursor ?? undefined,
    });

    expect(second.items.map((item) => item.id)).toEqual(['m2']);
    expect(second.hasMore).toBe(false);
    expect(second.nextCursor).toBeNull();
  });

  it('reports a missing group instead of an empty member list', async () => {
    await expect(
      listGroupMembers(createMemberPrisma(false) as never, 'missing'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('rejects a cursor minted for another group', async () => {
    const prisma = createMemberPrisma();
    const page = await listGroupMembers(prisma as never, 'g1', { take: 1 });
    await expect(
      listGroupMembers(prisma as never, 'g2', { cursor: page.nextCursor ?? undefined }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
