import { pickInMemoryFields } from '../routing/in-memory-routing-store';
import {
  createInMemoryGroupMemberDelegate,
  seedInMemoryGroupMember,
  type InMemoryGroupMember,
} from '../tickets/create-in-memory-group-member-delegate';
import type { InMemoryTicketChangeLog } from '../tickets/in-memory-tickets-types';
import { createInMemoryKnowledgeArticleDelegate } from './create-in-memory-knowledge-article-delegate';
import { createInMemoryKnowledgeFeedbackDelegate } from './create-in-memory-knowledge-feedback-delegate';
import type { InMemoryKnowledgeFeedback } from './create-in-memory-knowledge-feedback-delegate';
import type { KnowledgeArticleRecord } from './knowledge-base.types';

export function createInMemoryKnowledgePrisma() {
  const units = new Map<string, { id: string; ouPath: string }>();
  const services = new Map<string, { id: string }>();
  // W7.79: the INTERNAL audience policy reads the reader's home unit, so the in-memory user carries it.
  const users = new Map<
    string,
    { id: string; organizationalUnitId?: string | null }
  >();
  const groups = new Map<string, { id: string }>();
  const members = new Map<string, InMemoryGroupMember>();
  const articles = new Map<string, KnowledgeArticleRecord>();
  const feedbacks = new Map();
  const interceptResolutions = new Map<
    string,
    {
      id: string;
      userId: string;
      serviceId: string;
      organizationalUnitId: string;
      primaryArticleId: string | null;
      createdAt: Date;
    }
  >();
  const changeLogs: InMemoryTicketChangeLog[] = [];
  let nextIdentifier = 1;
  const now = () => new Date('2026-09-11T12:00:00.000Z');
  const nextId = () => `kb-record-${nextIdentifier++}`;

  const prisma = {
    organizationalUnit: {
      findUnique: async ({
        where,
        select,
      }: {
        where: { id: string };
        select?: Record<string, boolean>;
      }) => pickInMemoryFields(units.get(where.id), select),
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
      }: {
        where?: { id?: { in: readonly string[] } };
        select?: Record<string, boolean>;
      } = {}) =>
        [...services.values()].filter((item) =>
          where?.id === undefined ? true : where.id.in.includes(item.id),
        ),
    },
    user: {
      findUnique: async ({
        where,
        select,
      }: {
        where: { id: string };
        select?: Record<string, boolean>;
      }) => pickInMemoryFields(users.get(where.id), select),
      findMany: async ({
        where,
      }: {
        where?: { id?: { in: readonly string[] } };
        select?: Record<string, boolean>;
      } = {}) =>
        [...users.values()].filter((item) =>
          where?.id === undefined ? true : where.id.in.includes(item.id),
        ),
    },
    group: {
      findUnique: async ({
        where,
        select,
      }: {
        where: { id: string };
        select?: Record<string, boolean>;
      }) => pickInMemoryFields(groups.get(where.id), select),
      findMany: async ({
        where,
      }: {
        where?: { id?: { in: readonly string[] } };
        select?: Record<string, boolean>;
      } = {}) =>
        [...groups.values()].filter((item) =>
          where?.id === undefined ? true : where.id.in.includes(item.id),
        ),
    },
    groupMember: createInMemoryGroupMemberDelegate(members),
    knowledgeArticle: createInMemoryKnowledgeArticleDelegate(
      articles,
      nextId,
      now,
    ),
    knowledgeFeedback: createInMemoryKnowledgeFeedbackDelegate(
      feedbacks,
      nextId,
      now,
    ),
    knowledgeInterceptResolution: {
      create: async ({
        data,
        select,
      }: {
        data: {
          userId: string;
          serviceId: string;
          organizationalUnitId: string;
          primaryArticleId: string | null;
        };
        select?: { id?: boolean };
      }) => {
        const created = {
          id: nextId(),
          ...data,
          createdAt: now(),
        };
        interceptResolutions.set(created.id, created);
        return select?.id === true ? { id: created.id } : created;
      },
      findMany: async ({
        where,
      }: {
        where?: { userId?: string };
      } = {}) =>
        [...interceptResolutions.values()].filter((row) =>
          where?.userId === undefined ? true : row.userId === where.userId,
        ),
      count: async ({
        where,
      }: {
        where?: {
          createdAt?: { gte?: Date; lte?: Date };
          organizationalUnitId?: { in: readonly string[] };
        };
      } = {}) => {
        return [...interceptResolutions.values()].filter((row) => {
          if (
            where?.organizationalUnitId?.in !== undefined &&
            !where.organizationalUnitId.in.includes(row.organizationalUnitId)
          ) {
            return false;
          }
          if (
            where?.createdAt?.gte !== undefined &&
            row.createdAt < where.createdAt.gte
          ) {
            return false;
          }
          if (
            where?.createdAt?.lte !== undefined &&
            row.createdAt > where.createdAt.lte
          ) {
            return false;
          }
          return true;
        }).length;
      },
    },
    /* W3.72 (`BA-clog-08`): the recorder reads the chain head and takes the
       transaction-scoped lock before it writes. This double keeps no chain, so
       every row links to the genesis digest — these tests assert what was written,
       and the chain itself is proven by its own spec and against PostgreSQL. */
    $executeRaw: async () => 0,
    changeLog: {
      findFirst: async () => null,
      create: async ({ data }: { data: InMemoryTicketChangeLog }) => {
        changeLogs.push(data);
        return data;
      },
    },
    $transaction: async (callback: (client: unknown) => Promise<unknown>) =>
      callback(prisma),
  };

  return {
    prisma,
    changeLogs,
    articles,
    feedbacks,
    now,
    seedUnit: (unit: { id: string; ouPath: string }) => units.set(unit.id, unit),
    seedService: (service: { id: string }) => services.set(service.id, service),
    seedUser: (user: { id: string; organizationalUnitId?: string | null }) =>
      users.set(user.id, user),
    seedGroup: (group: { id: string }) => groups.set(group.id, group),
    seedGroupMember: (input: { groupId: string; userId: string }) =>
      seedInMemoryGroupMember(members, nextId, input),
    seedArticle: (article: KnowledgeArticleRecord) =>
      articles.set(article.id, article),
    seedFeedback: (
      feedback: Omit<InMemoryKnowledgeFeedback, 'id' | 'createdAt' | 'updatedAt'> & {
        id?: string;
        createdAt?: Date;
      },
    ) => {
      const timestamp = now();
      const created: InMemoryKnowledgeFeedback = {
        ...feedback,
        id: feedback.id ?? nextId(),
        createdAt: feedback.createdAt ?? timestamp,
        updatedAt: timestamp,
      };
      feedbacks.set(created.id, created);
    },
  };
}
