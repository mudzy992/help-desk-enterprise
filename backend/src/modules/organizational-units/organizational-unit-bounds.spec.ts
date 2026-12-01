import { BadRequestException, ConflictException } from '@nestjs/common';
import { assertSubtreeRewriteWithinBounds } from './assert-subtree-rewrite-within-bounds';
import { getOrganizationalUnit } from './get-organizational-unit';
import {
  getOrganizationalUnitSelectionTree,
} from './get-organizational-unit-selection-tree';
import { getOrganizationalUnitTree } from './get-organizational-unit-tree';
import { listOrganizationalUnitUsers } from './list-organizational-unit-users';
import { mapOrganizationalUnitError } from './map-organizational-unit-error';
import { OrganizationalUnitError } from './organizational-unit.error';
import { organizationalUnitLimits } from './organizational-unit.limits';
import {
  encodeOrganizationalUnitUserCursor,
  organizationalUnitUserFilterKey,
} from './organizational-unit-user-cursor';

/*
  W2.63 (`BA-organizational-units-08`): every read and the descendant rewrite is
  bounded by `organizationalUnitLimits`, and the bound is what the caller hits
  first — not the heap, not a lock held for seconds.

  These tests pin the three halves of that contract: the query asks for one row
  past the cap (so the refusal costs one row), the refusal is a named 409 that
  says which limit was crossed, and a page/cursor walk stays inside the page
  size without skipping or repeating a row.
*/

type Row = {
  id: string;
  name: string;
  type: 'SECTOR';
  distinguishedName: string;
  ouPath: string;
  company: null;
  department: null;
  parentId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

function unit(index: number, parentId: string | null = null): Row {
  const name = `Unit ${index}`;
  return {
    id: `ou-${index}`,
    name,
    type: 'SECTOR',
    distinguishedName: `OU=${name},DC=example,DC=test`,
    ouPath: `/${name}`,
    company: null,
    department: null,
    parentId,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  };
}

function treePrisma(rows: readonly Row[]) {
  const findMany = jest.fn().mockResolvedValue(rows);
  return { prisma: { organizationalUnit: { findMany } } as never, findMany };
}

describe('organizational unit bounds (W2.63)', () => {
  describe('tree read', () => {
    it('asks the database for exactly one row past the cap', async () => {
      const { prisma, findMany } = treePrisma([unit(1)]);
      await getOrganizationalUnitTree(prisma);
      expect(findMany.mock.calls[0][0]).toMatchObject({
        take: organizationalUnitLimits.maximumTreeNodes + 1,
      });
    });

    it('assembles a tree at the cap', async () => {
      const rows = Array.from({ length: organizationalUnitLimits.maximumTreeNodes }, (_, index) =>
        unit(index),
      );
      const { prisma } = treePrisma(rows);
      const tree = await getOrganizationalUnitTree(prisma);
      expect(tree).toHaveLength(organizationalUnitLimits.maximumTreeNodes);
    });

    it('refuses one row past the cap with a named 409 instead of building it', async () => {
      const rows = Array.from(
        { length: organizationalUnitLimits.maximumTreeNodes + 1 },
        (_, index) => unit(index),
      );
      const { prisma } = treePrisma(rows);
      await expect(getOrganizationalUnitTree(prisma)).rejects.toMatchObject({
        code: 'TREE_TOO_LARGE',
      });
      const error: unknown = await getOrganizationalUnitTree(prisma).catch((caught: unknown) => caught);
      expect(mapOrganizationalUnitError(error)).toBeInstanceOf(ConflictException);
    });

    it('bounds the selection tree the same way', async () => {
      const rows = Array.from(
        { length: organizationalUnitLimits.maximumTreeNodes + 1 },
        (_, index) => unit(index),
      );
      const { prisma, findMany } = treePrisma(rows);
      await expect(getOrganizationalUnitSelectionTree(prisma)).rejects.toMatchObject({
        code: 'TREE_TOO_LARGE',
      });
      expect(findMany.mock.calls[0][0]).toMatchObject({
        take: organizationalUnitLimits.maximumTreeNodes + 1,
      });
    });
  });

  describe('descendant rewrite', () => {
    it('accepts a subtree at the cap', () => {
      expect(() =>
        assertSubtreeRewriteWithinBounds(organizationalUnitLimits.maximumSubtreeRewriteNodes),
      ).not.toThrow();
    });

    it('refuses one descendant past the cap before the transaction opens', () => {
      expect(() =>
        assertSubtreeRewriteWithinBounds(
          organizationalUnitLimits.maximumSubtreeRewriteNodes + 1,
        ),
      ).toThrow(OrganizationalUnitError);
      try {
        assertSubtreeRewriteWithinBounds(
          organizationalUnitLimits.maximumSubtreeRewriteNodes + 1,
        );
      } catch (error) {
        expect(mapOrganizationalUnitError(error)).toBeInstanceOf(ConflictException);
      }
    });
  });

  describe('user page', () => {
    const unitId = 'ou-1';

    function userPagePrisma(users: readonly UserRow[]) {
      const findMany = jest.fn(async (args: UserQuery) => {
        const filtered = users.filter((user) => user.organizationalUnitId === args.where.organizationalUnitId);
        const after = args.where.OR === undefined ? filtered : filtered.filter((user) => {
          const [byName, byId] = args.where.OR as unknown as [
            { displayName: { gt: string } },
            { displayName: string; id: { gt: string } },
          ];
          return (
            user.displayName > byName.displayName.gt ||
            (user.displayName === byId.displayName && user.id > byId.id.gt)
          );
        });
        const ordered = [...after].sort(
          (left, right) =>
            left.displayName.localeCompare(right.displayName) || left.id.localeCompare(right.id),
        );
        return ordered.slice(0, args.take);
      });
      const count = jest.fn(async () => users.length);
      const prisma = {
        organizationalUnit: {
          findUnique: jest.fn().mockResolvedValue(unit(1)),
        },
        user: { findMany, count },
      } as never;
      return { prisma, findMany };
    }

    type UserRow = {
      id: string;
      email: string;
      displayName: string;
      organizationalUnitId: string;
    };
    type UserQuery = {
      where: {
        organizationalUnitId: string;
        OR?: readonly [
          { displayName: { gt: string } },
          { displayName: string; id: { gt: string } },
        ];
      };
      take: number;
    };

    const users: UserRow[] = Array.from({ length: 120 }, (_, index) => ({
      id: `user-${String(index).padStart(3, '0')}`,
      email: `user-${index}@example.test`,
      displayName: `User ${String(index).padStart(3, '0')}`,
      organizationalUnitId: unitId,
    }));

    it('returns one page, the true total and a cursor for the next page', async () => {
      const { prisma, findMany } = userPagePrisma(users);
      const first = await listOrganizationalUnitUsers(prisma, unitId, { take: 50 });
      expect(first.items).toHaveLength(50);
      expect(first.total).toBe(120);
      expect(first.hasMore).toBe(true);
      expect(first.nextCursor).not.toBeNull();
      expect(findMany.mock.calls[0][0]).toMatchObject({ take: 51 });
    });

    it('walks every row exactly once through the cursor', async () => {
      const { prisma } = userPagePrisma(users);
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const result = await listOrganizationalUnitUsers(prisma, unitId, { take: 50, cursor });
        seen.push(...result.items.map((item) => item.id));
        if (!result.hasMore) break;
        cursor = result.nextCursor ?? undefined;
      }
      expect(seen).toHaveLength(users.length);
      expect(new Set(seen).size).toBe(users.length);
      expect(seen).toEqual([...users].map((user) => user.id));
    });

    it('clamps a page request above the maximum instead of honouring it', async () => {
      const { prisma, findMany } = userPagePrisma(users);
      const page = await listOrganizationalUnitUsers(prisma, unitId, { take: 5000 });
      expect(page.items).toHaveLength(organizationalUnitLimits.userListMaximumTake);
      expect(findMany.mock.calls[0][0].take).toBe(organizationalUnitLimits.userListMaximumTake + 1);
    });

    it('rejects a cursor minted for another unit', async () => {
      const { prisma } = userPagePrisma(users);
      const foreign = encodeOrganizationalUnitUserCursor({
        displayName: 'User 000',
        id: 'user-000',
        filterKey: organizationalUnitUserFilterKey('ou-other'),
      });
      await expect(
        listOrganizationalUnitUsers(prisma, unitId, { take: 10, cursor: foreign }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('detail preview', () => {
    it('carries a capped preview plus the true user count', async () => {
      const findMany = jest.fn().mockResolvedValue([
        {
          id: 'user-1',
          email: 'user-1@example.test',
          displayName: 'User 1',
          organizationalUnitId: 'ou-1',
        },
      ]);
      const prisma = {
        organizationalUnit: {
          findUnique: jest.fn().mockResolvedValue(unit(1)),
          findMany: jest.fn().mockResolvedValue([]),
        },
        user: { findMany, count: jest.fn().mockResolvedValue(137) },
      } as never;
      const detail = await getOrganizationalUnit(prisma, 'ou-1');
      expect(detail.userCount).toBe(137);
      expect(findMany.mock.calls[0][0]).toMatchObject({
        take: organizationalUnitLimits.detailUserPreview,
      });
    });
  });
});
