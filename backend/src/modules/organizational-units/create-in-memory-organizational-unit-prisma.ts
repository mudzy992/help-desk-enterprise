import type { OrganizationalUnitType } from '../../generated/prisma/enums';
import {
  matchesInMemoryOrganizationalUnitWhere,
  pickSelectedFields,
  type InMemoryOrganizationalUnitWhere,
} from './match-in-memory-organizational-unit';

export type InMemoryOrganizationalUnit = {
  id: string;
  name: string;
  type: OrganizationalUnitType;
  distinguishedName: string;
  ouPath: string;
  company: string | null;
  department: string | null;
  parentId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type InMemoryOrganizationalUnitUser = {
  id: string;
  email: string;
  displayName: string;
  organizationalUnitId: string | null;
  isLocalOnly: boolean;
  entraObjectId: string | null;
  localPasswordHash: string | null;
  /**
   * W2.60 (`BA-organizational-units-05`): the version fence a unit write bumps, so
   * the in-memory client can prove the bump committed with the row instead of
   * only proving that a callback was called.
   */
  authzVersion?: number;
};

type WhereInput = InMemoryOrganizationalUnitWhere;

export function createInMemoryOrganizationalUnitPrisma(): {
  prisma: {
    organizationalUnit: Record<string, unknown>;
    user: Record<string, unknown>;
    group: Record<string, unknown>;
    asset: Record<string, unknown>;
    assetContract: Record<string, unknown>;
    softwareLicense: Record<string, unknown>;
    assetSignatory: Record<string, unknown>;
    changeRequest: Record<string, unknown>;
    knowledgeArticle: Record<string, unknown>;
    knowledgeInterceptResolution: Record<string, unknown>;
    problem: Record<string, unknown>;
    routingRule: Record<string, unknown>;
    slaRule: Record<string, unknown>;
    reportSchedule: Record<string, unknown>;
    ticket: Record<string, unknown>;
    userRole: Record<string, unknown>;
    auditLog: Record<string, unknown>;
    organizationalUnitCatalogRevision: Record<string, unknown>;
    $executeRaw: (query: TemplateStringsArray, ...values: unknown[]) => Promise<number>;
    $transaction: (callback: (client: unknown) => Promise<unknown>) => Promise<unknown>;
  };
  seedUnit: (unit: InMemoryOrganizationalUnit) => void;
  seedUser: (user: InMemoryOrganizationalUnitUser) => void;
  seedUserRole: (role: { userId: string; organizationalUnitId: string | null }) => void;
  getUser: (userId: string) => InMemoryOrganizationalUnitUser | null;
  getCatalogRevision: () => bigint;
} {
  let units = new Map<string, InMemoryOrganizationalUnit>();
  let users = new Map<string, InMemoryOrganizationalUnitUser>();
  const userRoles: { userId: string; organizationalUnitId: string | null }[] = [];
  let auditLogs: Array<Record<string, unknown>> = [];
  let catalogRows = new Map<string, InMemoryCatalogRow>();
  let nextIdentifier = 1;
  let nextAuditIdentifier = 1;
  const catalogRevision = { value: 0n };
  const prisma = {
    organizationalUnit: {
      findUnique: async ({
        where,
        include,
      }: {
        where: { id: string };
        include?: { _count?: { select: { children: boolean; users: boolean } } };
      }) => {
        const unit = units.get(where.id) ?? null;
        if (unit === null || include?._count === undefined) {
          return unit;
        }
        return {
          ...unit,
          _count: {
            children: [...units.values()].filter((item) => item.parentId === unit.id)
              .length,
            users: [...users.values()].filter(
              (item) => item.organizationalUnitId === unit.id,
            ).length,
          },
        };
      },
      findFirst: async ({ where }: { where: WhereInput }) => {
        return [...units.values()].find((unit) =>
          matchesInMemoryOrganizationalUnitWhere(unit, where),
        ) ?? null;
      },
      findMany: async ({
        where,
        select,
        orderBy,
      }: {
        where?: WhereInput;
        select?: Record<string, boolean>;
        orderBy?: unknown;
      } = {}) => {
        const matched = [...units.values()].filter((unit) =>
          where === undefined ? true : matchesInMemoryOrganizationalUnitWhere(unit, where),
        );
        matched.sort((left, right) => left.ouPath.localeCompare(right.ouPath));
        void orderBy;
        if (select === undefined) {
          return matched;
        }
        return matched.map((unit) => pickSelectedFields(unit, select));
      },
      count: async ({ where }: { where: { parentId: string } }) =>
        [...units.values()].filter((unit) => unit.parentId === where.parentId).length,
      create: async ({ data }: { data: Omit<InMemoryOrganizationalUnit, 'id' | 'createdAt' | 'updatedAt'> & { id?: string } }) => {
        assertUnique(units, data.distinguishedName, data.ouPath);
        const now = new Date('2026-09-10T10:00:00.000Z');
        const created: InMemoryOrganizationalUnit = {
          id: data.id ?? `ou-${nextIdentifier++}`,
          name: data.name,
          type: data.type,
          distinguishedName: data.distinguishedName,
          ouPath: data.ouPath,
          company: data.company ?? null,
          department: data.department ?? null,
          parentId: data.parentId ?? null,
          createdAt: now,
          updatedAt: now,
        };
        units.set(created.id, created);
        return created;
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Partial<InMemoryOrganizationalUnit>;
      }) => {
        const current = units.get(where.id);
        if (current === undefined) {
          return null;
        }
        const updated = {
          ...current,
          ...data,
          updatedAt: new Date('2026-09-10T11:00:00.000Z'),
        };
        units.set(where.id, updated);
        return updated;
      },
      delete: async ({ where }: { where: { id: string } }) => {
        const current = units.get(where.id);
        units.delete(where.id);
        return current;
      },
    },
    user: {
      count: async ({ where }: { where: { organizationalUnitId: string } }) =>
        [...users.values()].filter((user) => user.organizationalUnitId === where.organizationalUnitId).length,
      findUnique: async ({
        where,
        select,
      }: {
        where: { id: string };
        select?: Record<string, boolean>;
      }) => {
        const user = users.get(where.id) ?? null;
        if (user === null || select === undefined) {
          return user;
        }
        return pickSelectedFields(user, select);
      },
      findMany: async ({
        where,
        select,
      }: {
        where: { organizationalUnitId?: string; id?: { in: string[] } };
        select?: Record<string, boolean>;
      }) => {
        const matched = [...users.values()].filter((user) => {
          if (where.id?.in !== undefined) {
            return where.id.in.includes(user.id);
          }
          return user.organizationalUnitId === where.organizationalUnitId;
        });
        if (select === undefined) {
          return matched;
        }
        return matched.map((user) => pickSelectedFields(user, select));
      },
      /**
       * W2.60: `updateMany` exists so the fence (`authzVersion` increment) can be
       * committed for a set of users the same way the database does it.
       */
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: { in: string[] } };
        data: { authzVersion?: { increment: number } };
      }) => {
        const ids = where.id?.in ?? [];
        let count = 0;
        for (const id of ids) {
          const current = users.get(id);
          if (current === undefined) continue;
          users.set(id, applyUserData(current, data));
          count += 1;
        }
        return { count };
      },
      update: async ({
        where,
        data,
        select,
      }: {
        where: { id: string };
        data: {
          organizationalUnitId?: string | null;
          authzVersion?: { increment: number };
        };
        select?: Record<string, boolean>;
      }) => {
        const current = users.get(where.id);
        if (current === undefined) {
          return null;
        }
        const updated = applyUserData(current, data);
        users.set(where.id, updated);
        if (select === undefined) {
          return updated;
        }
        return pickSelectedFields(updated, select);
      },
    },
    group: { count: async () => 0 },
    asset: { count: async () => 0 },
    assetContract: { count: async () => 0 },
    softwareLicense: { count: async () => 0 },
    assetSignatory: { count: async () => 0 },
    changeRequest: { count: async () => 0 },
    knowledgeArticle: { count: async () => 0 },
    knowledgeInterceptResolution: { count: async () => 0 },
    problem: { count: async () => 0 },
    routingRule: { count: async () => 0 },
    slaRule: { count: async () => 0 },
    reportSchedule: { count: async () => 0 },
    ticket: { count: async () => 0 },
    // W2.37c: an OU edit realigns (or adopts) the catalogue mirror in the same
    // transaction, so the write path touches `manualDirectoryOrganizationalUnit`
    // even for units the test never put in the catalogue.
    manualDirectoryOrganizationalUnit: {
      count: async () => catalogRows.size,
      findMany: async ({ where }: { where?: CatalogWhere } = {}) =>
        [...catalogRows.values()].filter((row) =>
          matchesCatalogWhere(row, where),
        ),
      findFirst: async ({ where }: { where?: CatalogWhere } = {}) =>
        [...catalogRows.values()].find((row) => matchesCatalogWhere(row, where)) ??
        null,
      findUnique: async ({ where }: { where: CatalogUniqueWhere }) => {
        const rows = [...catalogRows.values()];
        if (where.distinguishedName !== undefined) {
          return rows.find((row) => row.distinguishedName === where.distinguishedName) ?? null;
        }
        if (where.organizationalUnitPath !== undefined) {
          return rows.find((row) => row.organizationalUnitPath === where.organizationalUnitPath) ?? null;
        }
        return null;
      },
      create: async ({ data }: { data: Omit<InMemoryCatalogRow, 'id'> }) => {
        const created: InMemoryCatalogRow = {
          id: `catalog-${nextIdentifier++}`,
          ...data,
        };
        catalogRows.set(created.id, created);
        return created;
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Partial<InMemoryCatalogRow>;
      }) => {
        const current = catalogRows.get(where.id);
        if (current === undefined) {
          throw new Error('catalogue row not found');
        }
        const next = { ...current, ...data };
        catalogRows.set(next.id, next);
        return next;
      },
      delete: async ({ where }: { where: { externalId?: string; id?: string } }) => {
        for (const [id, row] of catalogRows) {
          if (
            (where.id !== undefined && where.id === id) ||
            (where.externalId !== undefined && where.externalId === row.externalId)
          ) {
            catalogRows.delete(id);
            return row;
          }
        }
        return {};
      },
    },
    manualDirectoryUser: { count: async () => 0 },
    manualDirectoryGroup: { count: async () => 0 },
    userRole: {
      findFirst: async () => null,
      findMany: async ({ where, distinct }: {
        where?: { organizationalUnitId?: { in: readonly string[] } };
        distinct?: readonly string[];
      } = {}) => {
        const unitIds = where?.organizationalUnitId?.in;
        let holders = userRoles.filter((row) =>
          unitIds === undefined ||
          (row.organizationalUnitId !== null && unitIds.includes(row.organizationalUnitId)),
        );
        if (distinct?.includes('userId')) {
          const seen = new Set<string>();
          holders = holders.filter((row) => {
            if (seen.has(row.userId)) return false;
            seen.add(row.userId);
            return true;
          });
        }
        return holders.map(({ userId }) => ({ userId }));
      },
    },
    auditLog: {
      findFirst: async () => auditLogs[auditLogs.length - 1] ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = {
          ...data,
          id: `audit-${nextAuditIdentifier++}`,
          createdAt: new Date('2026-09-10T10:00:00.000Z'),
        };
        auditLogs.push(created);
        return created;
      },
    },
    // W2.11: topology writes bump the shared catalogue revision inside their
    // transaction. The in-memory client keeps the counter so a test can assert
    // "the bump committed with the write" instead of inferring it.
    organizationalUnitCatalogRevision: {
      findUnique: async () => ({ revision: catalogRevision.value }),
      upsert: async () => {
        catalogRevision.value += 1n;
        return { revision: catalogRevision.value };
      },
    },
    $executeRaw: async (_query: TemplateStringsArray, ..._values: unknown[]) => 0,
    $transaction: async (callback: (client: unknown) => Promise<unknown>) => {
      const originalUnits = units;
      const originalUsers = users;
      const originalAuditLogs = auditLogs;
      const originalNextIdentifier = nextIdentifier;
      const originalNextAuditIdentifier = nextAuditIdentifier;
      const originalCatalogRevision = catalogRevision.value;
      const originalCatalogRows = catalogRows;
      units = new Map(originalUnits);
      users = new Map(originalUsers);
      auditLogs = [...originalAuditLogs];
      catalogRows = new Map(originalCatalogRows);
      try {
        return await callback(prisma);
      } catch (error) {
        units = originalUnits;
        users = originalUsers;
        auditLogs = originalAuditLogs;
        nextIdentifier = originalNextIdentifier;
        nextAuditIdentifier = originalNextAuditIdentifier;
        catalogRevision.value = originalCatalogRevision;
        catalogRows = originalCatalogRows;
        throw error;
      }
    },
  };
  return {
    prisma,
    seedUnit: (unit) => {
      units.set(unit.id, unit);
    },
    seedUser: (user) => {
      users.set(user.id, { authzVersion: 1, ...user });
    },
    seedUserRole: (role) => {
      userRoles.push(role);
    },
    getUser: (userId) => users.get(userId) ?? null,
    getCatalogRevision: () => catalogRevision.value,
  };
}

/**
 * Applies the two shapes the OU write paths use: a plain assignment and Prisma's
 * `{ increment }` (W2.60's `authzVersion` fence).
 */
function applyUserData(
  user: InMemoryOrganizationalUnitUser,
  data: {
    organizationalUnitId?: string | null;
    authzVersion?: { increment: number };
  },
): InMemoryOrganizationalUnitUser {
  const next = { ...user };
  if (data.organizationalUnitId !== undefined) {
    next.organizationalUnitId = data.organizationalUnitId;
  }
  if (data.authzVersion?.increment !== undefined) {
    next.authzVersion = (next.authzVersion ?? 1) + data.authzVersion.increment;
  }
  return next;
}

function assertUnique(
  units: Map<string, InMemoryOrganizationalUnit>,
  distinguishedName: string,
  ouPath: string,
): void {
  for (const unit of units.values()) {
    if (unit.distinguishedName.toLowerCase() === distinguishedName.toLowerCase()) {
      throw { code: 'P2002', meta: { target: ['distinguishedName'] } };
    }
    if (unit.ouPath === ouPath) {
      throw { code: 'P2002', meta: { target: ['ouPath'] } };
    }
  }
}

type InMemoryCatalogRow = {
  id: string;
  externalId: string;
  displayName: string;
  distinguishedName: string;
  organizationalUnitPath: string;
  parentExternalId: string | null;
  type: OrganizationalUnitType;
};

type CatalogUniqueWhere = {
  distinguishedName?: string;
  organizationalUnitPath?: string;
};

type CatalogWhere = {
  organizationalUnitPath?: string | { startsWith?: string };
  distinguishedName?: string;
  id?: string;
  OR?: readonly ({ organizationalUnitPath?: string; distinguishedName?: string })[];
};

function matchesCatalogWhere(
  row: InMemoryCatalogRow,
  where: CatalogWhere | undefined,
): boolean {
  if (where === undefined) {
    return true;
  }
  if (where.id !== undefined && row.id !== where.id) {
    return false;
  }
  if (where.distinguishedName !== undefined && row.distinguishedName !== where.distinguishedName) {
    return false;
  }
  if (typeof where.organizationalUnitPath === 'string' && row.organizationalUnitPath !== where.organizationalUnitPath) {
    return false;
  }
  if (
    typeof where.organizationalUnitPath === 'object' &&
    where.organizationalUnitPath?.startsWith !== undefined &&
    !row.organizationalUnitPath.startsWith(where.organizationalUnitPath.startsWith)
  ) {
    return false;
  }
  if (where.OR !== undefined) {
    return where.OR.some((clause) =>
      clause.organizationalUnitPath !== undefined
        ? clause.organizationalUnitPath === row.organizationalUnitPath
        : clause.distinguishedName === row.distinguishedName,
    );
  }
  return true;
}
