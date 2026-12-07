import type { ChangeLogDiffPayload } from '../change-log/change-log.types';
import {
  matchesInMemoryRoutingRule,
  pickInMemoryFields,
  type InMemoryRoutingRuleWhere,
} from './in-memory-routing-store';
import type { RoutingRuleRecord } from './routing.types';

export type InMemoryRoutingUnit = {
  readonly id: string;
  readonly parentId: string | null;
  readonly ouPath: string;
};

export type InMemoryRoutingService = {
  readonly id: string;
  readonly name: string;
  readonly lifecycle: string;
  readonly availability: string;
};

export type InMemoryRoutingGroup = {
  readonly id: string;
  readonly name: string;
  readonly organizationalUnitPath?: string;
};

export type InMemoryRoutingServiceWhere = {
  readonly id?: string | { readonly gt?: string; readonly in?: readonly string[] };
  readonly name?: string | { readonly gt?: string };
  readonly lifecycle?: string;
  readonly OR?: readonly InMemoryRoutingServiceWhere[];
};

type RoutingRuleWhere = InMemoryRoutingRuleWhere;

function matchesInMemoryRoutingService(
  service: InMemoryRoutingService,
  where?: InMemoryRoutingServiceWhere,
): boolean {
  if (where === undefined) return true;
  if (where.lifecycle !== undefined && service.lifecycle !== where.lifecycle) {
    return false;
  }
  if (where.id !== undefined) {
    if (typeof where.id === 'string' && service.id !== where.id) return false;
    if (
      typeof where.id !== 'string' &&
      where.id.in !== undefined &&
      !where.id.in.includes(service.id)
    ) {
      return false;
    }
    if (
      typeof where.id !== 'string' &&
      where.id.gt !== undefined &&
      service.id <= where.id.gt
    ) {
      return false;
    }
  }
  if (where.name !== undefined) {
    if (typeof where.name === 'string' && service.name !== where.name) return false;
    if (
      typeof where.name !== 'string' &&
      where.name.gt !== undefined &&
      service.name <= where.name.gt
    ) {
      return false;
    }
  }
  return where.OR === undefined || where.OR.some((clause) =>
    matchesInMemoryRoutingService(service, clause),
  );
}

export type InMemoryChangeLogWhere = {
  readonly entityType?: string;
  readonly entityId?: string | { readonly in: readonly string[] };
  readonly scopeOriginUnitId?: string;
  readonly scopeServiceId?: string;
  readonly createdAt?: Date | { readonly lt: Date };
  readonly id?: { readonly lt: string };
  readonly OR?: readonly InMemoryChangeLogWhere[];
  readonly AND?: readonly InMemoryChangeLogWhere[];
};

export type InMemoryRoutingChangeLog = {
  id: string;
  entityType: string;
  entityId: string;
  reason: string;
  diff: ChangeLogDiffPayload;
  actorUserId: string | null;
  scopeOriginUnitId: string | null;
  scopeServiceId: string | null;
  createdAt: Date;
  actor: { displayName: string } | null;
};

export function createInMemoryRoutingPrisma() {
  const units = new Map<string, InMemoryRoutingUnit>();
  const services = new Map<string, InMemoryRoutingService>();
  const groups = new Map<string, InMemoryRoutingGroup>();
  const rules = new Map<string, RoutingRuleRecord>();
  const changeLogs: InMemoryRoutingChangeLog[] = [];
  let nextIdentifier = 1;
  let nextChangeAt = new Date('2026-09-11T08:00:00.000Z').getTime();
  const now = () => new Date('2026-09-11T08:00:00.000Z');
  const nextChangeTimestamp = () => {
    nextChangeAt += 1000;
    return new Date(nextChangeAt);
  };
  const nextId = () => `routing-${nextIdentifier++}`;

  const prisma = {
    organizationalUnit: {
      findUnique: async ({
        where,
        select,
      }: {
        where: { id: string };
        select?: Record<string, boolean>;
      }) => pickInMemoryFields(units.get(where.id), select),
      findMany: async ({
        where,
        select,
      }: {
        where?: { id?: string | { in: readonly string[] } };
        select?: Record<string, boolean>;
        orderBy?: unknown;
      } = {}) =>
        [...units.values()]
          .filter((unit) => {
            if (where?.id === undefined) return true;
            return typeof where.id === 'string'
              ? unit.id === where.id
              : where.id.in.includes(unit.id);
          })
          .sort((left, right) => left.ouPath.localeCompare(right.ouPath))
          .map((unit) => pickInMemoryFields(unit, select)),
    },
    service: {
      findUnique: async ({
        where,
        select,
      }: {
        where: { id: string };
        select?: Record<string, boolean>;
      }) => pickInMemoryFields(services.get(where.id), select),
      findMany: async ({
        where,
        select,
        take,
      }: {
        where?: InMemoryRoutingServiceWhere;
        select?: Record<string, boolean>;
        orderBy?: unknown;
        take?: number;
      } = {}) => {
        const matched = [...services.values()]
          .filter((service) => matchesInMemoryRoutingService(service, where))
          .sort((left, right) =>
            left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
          );
        return (take === undefined ? matched : matched.slice(0, take)).map(
          (service) => pickInMemoryFields(service, select),
        );
      },
      count: async ({ where }: { where?: InMemoryRoutingServiceWhere } = {}) =>
        [...services.values()].filter((service) =>
          matchesInMemoryRoutingService(service, where),
        ).length,
    },
    group: {
      findUnique: async ({
        where,
        select,
      }: {
        where: { id: string };
        select?: Record<string, unknown>;
      }) => {
        const group = groups.get(where.id);
        if (group === undefined) return null;
        if (select?.organizationalUnit !== undefined) {
          return {
            organizationalUnit: { ouPath: group.organizationalUnitPath ?? '/' },
          };
        }
        return pickInMemoryFields(group, select as Record<string, boolean> | undefined);
      },
      findMany: async ({
        where,
        select,
      }: {
        where?: { id?: { in: readonly string[] } };
        select?: Record<string, unknown>;
      } = {}) =>
        [...groups.values()]
          .filter((group) =>
            where?.id === undefined ? true : where.id.in.includes(group.id),
          )
          .map((group) => {
            if (select?.organizationalUnit !== undefined) {
              return {
                id: group.id,
                name: group.name,
                organizationalUnit: {
                  ouPath: group.organizationalUnitPath ?? '/',
                },
              };
            }
            return pickInMemoryFields(
              group,
              select as Record<string, boolean> | undefined,
            );
          }),
    },
    routingRule: createRoutingRuleDelegate(rules, nextId, now),
    /* W3.72 (`BA-clog-08`): the recorder reads the chain head and takes the
       transaction-scoped lock before it writes. This double keeps no chain, so
       every row links to the genesis digest — these tests assert what was written,
       and the chain itself is proven by its own spec and against PostgreSQL. */
    $executeRaw: async () => 0,
    changeLog: {
      findFirst: async () => null,
      create: async ({
        data,
      }: {
        data: {
          entityType: string;
          entityId: string;
          reason: string;
          diff: ChangeLogDiffPayload;
          actorUserId: string | null;
          scopeOriginUnitId?: string;
          scopeServiceId?: string;
        };
      }) => {
        const entry: InMemoryRoutingChangeLog = {
          id: `change-${changeLogs.length + 1}`,
          entityType: data.entityType,
          entityId: data.entityId,
          reason: data.reason,
          diff: data.diff,
          actorUserId: data.actorUserId,
          scopeOriginUnitId: data.scopeOriginUnitId ?? null,
          scopeServiceId: data.scopeServiceId ?? null,
          createdAt: nextChangeTimestamp(),
          actor:
            data.actorUserId === null
              ? null
              : { displayName: data.actorUserId },
        };
        changeLogs.push(entry);
        return entry;
      },
      findMany: async ({ where, take }: {
        where?: InMemoryChangeLogWhere;
        orderBy?: unknown;
        include?: unknown;
        take?: number;
      }) => {
        const sorted = changeLogs
          .filter((entry) => matchesChangeLog(entry, where))
          .sort((left, right) =>
            right.createdAt.getTime() - left.createdAt.getTime() ||
            right.id.localeCompare(left.id),
          );
        return take === undefined ? sorted : sorted.slice(0, take);
      },
      count: async ({ where }: { where?: InMemoryChangeLogWhere } = {}) =>
        changeLogs.filter((entry) => matchesChangeLog(entry, where)).length,
    },
    $transaction: async (callback: (client: unknown) => Promise<unknown>) =>
      callback(prisma),
  };

  return {
    prisma,
    seedUnit: (unit: InMemoryRoutingUnit) => units.set(unit.id, unit),
    seedService: (service: InMemoryRoutingService) =>
      services.set(service.id, service),
    seedGroup: (group: InMemoryRoutingGroup) => groups.set(group.id, group),
    seedRule: (rule: RoutingRuleRecord) => rules.set(rule.id, rule),
    getService: (id: string) => services.get(id),
    changeLogs,
  };
}

function matchesChangeLog(
  entry: InMemoryRoutingChangeLog,
  where?: InMemoryChangeLogWhere,
): boolean {
  if (where === undefined) return true;
  if (where.entityType !== undefined && entry.entityType !== where.entityType) return false;
  if (typeof where.entityId === 'string' && entry.entityId !== where.entityId) return false;
  if (typeof where.entityId === 'object' && !where.entityId.in.includes(entry.entityId)) return false;
  if (where.scopeOriginUnitId !== undefined && entry.scopeOriginUnitId !== where.scopeOriginUnitId) return false;
  if (where.scopeServiceId !== undefined && entry.scopeServiceId !== where.scopeServiceId) return false;
  if (where.createdAt instanceof Date && entry.createdAt.getTime() !== where.createdAt.getTime()) return false;
  if (typeof where.createdAt === 'object' && !(where.createdAt instanceof Date) && entry.createdAt >= where.createdAt.lt) return false;
  if (where.id?.lt !== undefined && entry.id >= where.id.lt) return false;
  if (where.AND !== undefined && !where.AND.every((part) => matchesChangeLog(entry, part))) return false;
  return where.OR === undefined || where.OR.some((part) => matchesChangeLog(entry, part));
}

function createRoutingRuleDelegate(
  rules: Map<string, RoutingRuleRecord>,
  nextId: () => string,
  now: () => Date,
) {
  return {
    findUnique: async ({ where }: { where: { id: string } }) =>
      rules.get(where.id) ?? null,
    findMany: async ({
      where,
      select,
      take,
    }: {
      where?: RoutingRuleWhere;
      select?: Record<string, boolean>;
      orderBy?: unknown;
      take?: number;
    } = {}) => {
      const matched = [...rules.values()]
        .filter((rule) => matchesInMemoryRoutingRule(rule, where))
        .sort((left, right) =>
          left.serviceId === right.serviceId
            ? left.originUnitId === right.originUnitId
              ? left.id.localeCompare(right.id)
              : left.originUnitId.localeCompare(right.originUnitId)
            : left.serviceId.localeCompare(right.serviceId),
        );
      return (take === undefined ? matched : matched.slice(0, take)).map((rule) =>
        pickInMemoryFields(rule, select),
      );
    },
    count: async ({ where }: { where?: RoutingRuleWhere } = {}) =>
      [...rules.values()].filter((rule) => matchesInMemoryRoutingRule(rule, where))
        .length,
    create: async ({
      data,
    }: {
      data: { originUnitId: string; serviceId: string; groupId: string };
    }) => {
      for (const existing of rules.values()) {
        if (
          existing.originUnitId === data.originUnitId &&
          existing.serviceId === data.serviceId
        ) {
          throw {
            code: 'P2002',
            meta: { target: ['originUnitId', 'serviceId'] },
          };
        }
      }
      const created: RoutingRuleRecord = {
        id: nextId(),
        originUnitId: data.originUnitId,
        serviceId: data.serviceId,
        groupId: data.groupId,
        createdAt: now(),
        updatedAt: now(),
      };
      rules.set(created.id, created);
      return created;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: { id: string; updatedAt: Date };
      data: { groupId: string };
    }) => {
      const existing = rules.get(where.id);
      if (
        existing === undefined ||
        existing.updatedAt.getTime() !== where.updatedAt.getTime()
      ) {
        return { count: 0 };
      }
      rules.set(where.id, {
        ...existing,
        groupId: data.groupId,
        updatedAt: new Date(existing.updatedAt.getTime() + 1),
      });
      return { count: 1 };
    },
    delete: async ({ where }: { where: { id: string } }) => {
      const existing = rules.get(where.id);
      if (existing === undefined) {
        throw { code: 'P2025' };
      }
      rules.delete(where.id);
      return existing;
    },
  };
}
