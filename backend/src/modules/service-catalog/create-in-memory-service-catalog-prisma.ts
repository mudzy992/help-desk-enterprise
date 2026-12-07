import { createInMemoryFormVersionDelegate } from "./create-in-memory-form-version-delegate";
import { createInMemoryServiceCategoryDelegate } from "./create-in-memory-service-category-delegate";
import { createInMemoryServiceDelegate } from "./create-in-memory-service-delegate";
import { createInMemoryServiceDowntimeWindowDelegate } from "./create-in-memory-service-downtime-window-delegate";
import { createInMemoryTicketDelegate } from "./create-in-memory-ticket-delegate";
import {
  emptyServiceDependents,
  type ServiceDependents,
} from "./in-memory-service-catalog-store";
import type { DowntimeWindowRecord } from "./service-availability.types";
import type {
  ServiceCategoryRecord,
  ServiceRecord,
} from "./service-catalog.types";
import type { FormVersionRecord } from "./service-forms.types";
import type { TicketFormVersionRecord } from "./create-in-memory-ticket-delegate";
import type { ServiceOnboardingPersistence } from "../service-onboarding/to-onboarding-record";

export type InMemoryServiceCategory = ServiceCategoryRecord;
export type InMemoryService = ServiceRecord;

export type InMemoryServiceCatalogChangeLog = {
  entityType: string;
  entityId: string;
  reason: string;
  diff: object;
  actorUserId: string | null;
};

export function createInMemoryServiceCatalogPrisma(): {
  prisma: {
    serviceCategory: Record<string, unknown>;
    service: Record<string, unknown>;
    serviceDowntimeWindow: Record<string, unknown>;
    formVersion: Record<string, unknown>;
    ticket: Record<string, unknown>;
    serviceOnboarding: Record<string, unknown>;
    serviceIncidentService: {
      findMany: () => Promise<readonly { serviceId: string; incident: { impact: string } }[]>;
    };
    policyPack: Record<string, unknown>;
    changeLog: Record<string, unknown>;
    $transaction: (
      callback: (client: unknown) => Promise<unknown>,
    ) => Promise<unknown>;
  };
  seedCategory: (category: InMemoryServiceCategory) => void;
  seedService: (service: InMemoryService) => void;
  seedFormVersion: (version: FormVersionRecord) => void;
  seedTicket: (ticket: TicketFormVersionRecord) => void;
  seedPolicyPack: (id: string) => void;
  seedOnboarding: (onboarding: ServiceOnboardingPersistence) => void;
  onboardingFindManyCalls: () => number;
  seedServiceDependents: (
    serviceId: string,
    dependents: Partial<ServiceDependents>,
  ) => void;
  changeLogs: InMemoryServiceCatalogChangeLog[];
} {
  const categories = new Map<string, InMemoryServiceCategory>();
  const services = new Map<string, InMemoryService>();
  const downtimeWindows = new Map<string, DowntimeWindowRecord>();
  const formVersions = new Map<string, FormVersionRecord>();
  const tickets = new Map<string, TicketFormVersionRecord>();
  const policyPacks = new Set<string>();
  const onboardings = new Map<string, ServiceOnboardingPersistence>();
  let onboardingFindManyCallCount = 0;
  const dependents = new Map<string, ServiceDependents>();
  const changeLogs: InMemoryServiceCatalogChangeLog[] = [];
  let nextIdentifier = 1;
  const now = () => new Date("2026-09-10T10:00:00.000Z");
  const nextId = () => `record-${nextIdentifier++}`;

  const prisma = {
    serviceCategory: createInMemoryServiceCategoryDelegate(
      categories,
      nextId,
      now,
    ),
    service: createInMemoryServiceDelegate(
      services,
      dependents,
      nextId,
      now,
      downtimeWindows,
      formVersions,
      tickets,
    ),
    formVersion: createInMemoryFormVersionDelegate(
      formVersions,
      nextId,
      now,
      (formVersionId) =>
        [...tickets.values()].filter(
          (ticket) => ticket.formVersionId === formVersionId,
        ).length,
    ),
    ticket: createInMemoryTicketDelegate(tickets, nextId),
    serviceIncidentService: {
      findMany: async () => [],
    },
    serviceOnboarding: {
      findMany: async ({
        where,
      }: {
        where: { serviceId: { in: string[] } };
      }) => {
        onboardingFindManyCallCount += 1;
        const serviceIds = new Set(where.serviceId.in);
        return [...onboardings.values()].filter((row) =>
          serviceIds.has(row.serviceId),
        );
      },
    },
    serviceDowntimeWindow: createInMemoryServiceDowntimeWindowDelegate(
      downtimeWindows,
      nextId,
      now,
    ),
    policyPack: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        policyPacks.has(where.id) ? { id: where.id } : null,
    },
    /* W3.72 (`BA-clog-08`): the recorder reads the chain head and takes the
       transaction-scoped lock before it writes. This double keeps no chain, so
       every row links to the genesis digest — these tests assert what was written,
       and the chain itself is proven by its own spec and against PostgreSQL. */
    $executeRaw: async () => 0,
    changeLog: {
      findFirst: async () => null,
      create: async ({ data }: { data: InMemoryServiceCatalogChangeLog }) => {
        changeLogs.push(data);
        return data;
      },
    },
    $transaction: async (callback: (client: unknown) => Promise<unknown>) =>
      callback({ ...prisma, $queryRaw: async () => [] }),
  };

  return {
    prisma,
    seedCategory: (category) => {
      categories.set(category.id, category);
    },
    seedService: (service) => {
      services.set(service.id, service);
    },
    seedFormVersion: (version) => {
      formVersions.set(version.id, version);
    },
    seedTicket: (ticket) => {
      tickets.set(ticket.id, ticket);
    },
    seedPolicyPack: (id) => {
      policyPacks.add(id);
    },
    seedOnboarding: (onboarding) => {
      onboardings.set(onboarding.id, onboarding);
    },
    onboardingFindManyCalls: () => onboardingFindManyCallCount,
    seedServiceDependents: (serviceId, counts) => {
      dependents.set(serviceId, {
        ...emptyServiceDependents(),
        ...counts,
      });
    },
    changeLogs,
  };
}
