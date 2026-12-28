import type { Prisma } from '../../generated/prisma/client';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { SettingValue } from '../settings/settings.types';
import {
  routingConfigurationFromSettings,
  toFormVersionSnapshot,
  toIsoDate,
  toJsonValue,
  toServiceSnapshot,
} from '../config-versioning/serialize-config-snapshot';
import { stableJsonStringify } from '../config-versioning/catalog-state-hash';
import type {
  ConfigFormVersionSnapshot,
  ConfigServiceSnapshot,
} from '../config-versioning/config-versioning.types';
import { configVersioningScopeValues } from '../config-versioning/config-versioning.constants';
import { selectSupportBundleConfigSettings } from './support-bundle-content-allowlist';

const supportBundleReadPageSize = 128;

type SupportBundleConfigReadClient = Pick<
  Prisma.TransactionClient,
  | 'routingRule'
  | 'businessHoursCalendar'
  | 'slaProfile'
  | 'slaRule'
  | 'slaEscalationRule'
  | 'priorityMatrixRule'
  | 'service'
  | 'formVersion'
  | 'organizationalUnit'
  | 'group'
  | 'responseTemplate'
  | 'playbook'
>;

/**
 * Serializes the global config snapshot one database page / one JSON row at a time.
 * The caller supplies a transaction client so the catalog hash pre-pass and the
 * emitted rows observe the same repeatable-read snapshot.
 */
export function createSupportBundleConfigSnapshotStream(input: {
  readonly prisma: SupportBundleConfigReadClient;
  readonly settings: Readonly<Record<string, SettingValue>>;
  readonly capturedAt: Date;
  readonly signal?: AbortSignal;
}): Readable {
  return Readable.from(streamConfigSnapshotJson(input), { objectMode: false });
}

async function* streamConfigSnapshotJson(input: {
  readonly prisma: SupportBundleConfigReadClient;
  readonly settings: Readonly<Record<string, SettingValue>>;
  readonly capturedAt: Date;
  readonly signal?: AbortSignal;
}): AsyncGenerator<string> {
  const { prisma, settings, capturedAt, signal } = input;
  throwIfAborted(signal);
  const catalogStateHash = await computeCatalogStateHashByPage(prisma, signal);
  const scopes = stringify(configVersioningScopeValues);
  const allowlistedSettings = selectSupportBundleConfigSettings(settings);

  yield '{"schemaVersion":1,"capturedAt":';
  yield stringify(capturedAt.toISOString());
  yield ',"scopes":';
  yield scopes;
  yield ',"rollbackOfVersion":null,"catalogStateHash":';
  yield stringify(catalogStateHash);
  yield ',"settings":';
  yield stringify(allowlistedSettings);
  yield ',"routing":{"rules":';
  yield* jsonArray(
    rowsByOffset((skip) =>
      prisma.routingRule.findMany({
        orderBy: [
          { serviceId: 'asc' },
          { originUnitId: 'asc' },
          { id: 'asc' },
        ],
        skip,
        take: supportBundleReadPageSize,
        select: { id: true, originUnitId: true, serviceId: true, groupId: true },
      }),
      signal,
    ),
    (row) => ({
      id: row.id,
      originUnitId: row.originUnitId,
      serviceId: row.serviceId,
      groupId: row.groupId,
    }),
  );
  yield ',"configuration":';
  yield stringify(routingConfigurationFromSettings(allowlistedSettings));
  yield '},"sla":{"calendars":';
  yield* jsonArray(
    rowsByOffset((skip) =>
      prisma.businessHoursCalendar.findMany({
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip,
        take: supportBundleReadPageSize,
        include: {
          holidays: {
            orderBy: [{ date: 'asc' }, { id: 'asc' }],
          },
        },
      }),
      signal,
    ),
    (calendar) => ({
      id: calendar.id,
      key: calendar.key,
      name: calendar.name,
      timezone: calendar.timezone,
      weeklyHours: toJsonValue(calendar.weeklyHours),
      isActive: calendar.isActive,
      holidays: calendar.holidays.map((holiday) => ({
        date: toIsoDate(holiday.date),
        name: holiday.name,
      })),
    }),
  );
  yield ',"profiles":';
  yield* jsonArray(
    rowsByOffset((skip) =>
      prisma.slaProfile.findMany({
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip,
        take: supportBundleReadPageSize,
        select: {
          id: true,
          key: true,
          name: true,
          description: true,
          calendarId: true,
          isActive: true,
        },
      }),
      signal,
    ),
    (profile) => profile,
  );
  yield ',"rules":';
  yield* jsonArray(
    rowsByOffset((skip) =>
      prisma.slaRule.findMany({
        orderBy: [{ evaluationOrder: 'asc' }, { id: 'asc' }],
        skip,
        take: supportBundleReadPageSize,
        select: {
          id: true,
          slaProfileId: true,
          priority: true,
          responseMinutes: true,
          resolutionMinutes: true,
          evaluationOrder: true,
          organizationalUnitId: true,
          serviceId: true,
        },
      }),
      signal,
    ),
    (rule) => rule,
  );
  yield ',"escalations":';
  yield* jsonArray(
    rowsById((afterId) =>
      prisma.slaEscalationRule.findMany({
        where: afterId === null ? undefined : { id: { gt: afterId } },
        orderBy: { id: 'asc' },
        take: supportBundleReadPageSize,
        select: {
          id: true,
          slaProfileId: true,
          triggerOffsetMinutes: true,
          targetGroupId: true,
          targetOnCall: true,
        },
      }),
      signal,
    ),
    (rule) => ({
      id: rule.id,
      slaProfileId: rule.slaProfileId,
      triggerOffsetMinutes: rule.triggerOffsetMinutes,
      targetGroupId: rule.targetGroupId,
      ...(rule.targetOnCall ? { targetOnCall: true } : {}),
    }),
  );
  yield ',"priorityMatrix":';
  yield* jsonArray(
    rowsById((afterId) =>
      prisma.priorityMatrixRule.findMany({
        where: afterId === null ? undefined : { id: { gt: afterId } },
        orderBy: { id: 'asc' },
        take: supportBundleReadPageSize,
        select: { id: true, impact: true, urgency: true, priority: true },
      }),
      signal,
    ),
    (rule) => rule,
  );
  yield '},"catalog":{"services":';
  yield* jsonArray(
    rowsByOffset((skip) =>
      prisma.service.findMany({
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip,
        take: supportBundleReadPageSize,
        select: {
          id: true,
          name: true,
          slug: true,
          categoryId: true,
          lifecycle: true,
          availability: true,
          classification: true,
          requiresApproval: true,
          isConfidentialDefault: true,
          autoAssignStrategy: true,
          slaProfileId: true,
          policyPackId: true,
        },
      }),
      signal,
    ),
    (service): ConfigServiceSnapshot => toServiceSnapshot(service),
  );
  yield '},"forms":{"versions":';
  yield* jsonArray(
    rowsByOffset((skip) =>
      prisma.formVersion.findMany({
        orderBy: [
          { serviceId: 'asc' },
          { version: 'asc' },
          { id: 'asc' },
        ],
        skip,
        take: supportBundleReadPageSize,
        select: { id: true, serviceId: true, version: true, schema: true, status: true },
      }),
      signal,
    ),
    (form): ConfigFormVersionSnapshot => toFormVersionSnapshot(form),
  );
  yield '},"references":{"organizationalUnits":';
  yield* jsonArray(
    rowsByOffset((skip) =>
      prisma.organizationalUnit.findMany({
        orderBy: [{ ouPath: 'asc' }, { id: 'asc' }],
        skip,
        take: supportBundleReadPageSize,
        select: { id: true, parentId: true, ouPath: true },
      }),
      signal,
    ),
    (unit) => unit,
  );
  yield ',"groups":';
  yield* jsonArray(
    rowsById((afterId) =>
      prisma.group.findMany({
        where: afterId === null ? undefined : { id: { gt: afterId } },
        orderBy: { id: 'asc' },
        take: supportBundleReadPageSize,
        select: { id: true },
      }),
      signal,
    ),
    (group) => group,
  );
  yield '},"templates":{"responseTemplates":';
  yield* jsonArray(
    rowsById((afterId) =>
      prisma.responseTemplate.findMany({
        where: {
          ownerUserId: null,
          ...(afterId === null ? {} : { id: { gt: afterId } }),
        },
        orderBy: { id: 'asc' },
        take: supportBundleReadPageSize,
        select: {
          id: true,
          name: true,
          bodyBs: true,
          bodyEn: true,
          kind: true,
          tags: true,
          isActive: true,
          deletedAt: true,
          services: { select: { serviceId: true } },
          categories: { select: { categoryId: true } },
          groups: { select: { groupId: true } },
        },
      }),
      signal,
    ),
    (template) => ({
      id: template.id,
      name: template.name,
      bodyBs: template.bodyBs,
      bodyEn: template.bodyEn,
      kind: template.kind,
      tags: template.tags,
      isActive: template.isActive,
      deletedAt: template.deletedAt?.toISOString() ?? null,
      scope: {
        serviceIds: template.services.map(({ serviceId }) => serviceId).sort(),
        categoryIds: template.categories
          .map(({ categoryId }) => categoryId)
          .sort(),
        groupIds: template.groups.map(({ groupId }) => groupId).sort(),
      },
    }),
  );
  yield ',"playbooks":';
  yield* jsonArray(
    rowsById((afterId) =>
      prisma.playbook.findMany({
        where: afterId === null ? undefined : { id: { gt: afterId } },
        orderBy: { id: 'asc' },
        take: supportBundleReadPageSize,
        select: {
          id: true,
          name: true,
          description: true,
          isActive: true,
          version: true,
          deletedAt: true,
          services: { select: { serviceId: true } },
          categories: { select: { categoryId: true } },
          steps: {
            select: {
              stepKey: true,
              position: true,
              title: true,
              instructions: true,
              required: true,
              knowledgeArticleId: true,
              responseTemplateId: true,
            },
            orderBy: [{ position: 'asc' }, { stepKey: 'asc' }],
          },
        },
      }),
      signal,
    ),
    (playbook) => ({
      id: playbook.id,
      name: playbook.name,
      description: playbook.description,
      isActive: playbook.isActive,
      version: playbook.version,
      deletedAt: playbook.deletedAt?.toISOString() ?? null,
      scope: {
        serviceIds: playbook.services.map(({ serviceId }) => serviceId).sort(),
        categoryIds: playbook.categories
          .map(({ categoryId }) => categoryId)
          .sort(),
      },
      steps: playbook.steps.map((step) => ({
        stepKey: step.stepKey,
        position: step.position,
        title: step.title,
        instructions: step.instructions,
        required: step.required,
        knowledgeArticleId: step.knowledgeArticleId,
        responseTemplateId: step.responseTemplateId,
      })),
    }),
  );
  yield '}}\n';
}

async function computeCatalogStateHashByPage(
  prisma: SupportBundleConfigReadClient,
  signal: AbortSignal | undefined,
): Promise<string> {
  const hash = createHash('sha256');
  hash.update('{"forms":[');
  await appendRowsToHash(
    hash,
    rowsById((afterId) =>
      prisma.formVersion.findMany({
        where: afterId === null ? undefined : { id: { gt: afterId } },
        orderBy: { id: 'asc' },
        take: supportBundleReadPageSize,
      }),
      signal,
    ),
  );
  hash.update('],"services":[');
  await appendRowsToHash(
    hash,
    rowsById((afterId) =>
      prisma.service.findMany({
        where: afterId === null ? undefined : { id: { gt: afterId } },
        orderBy: { id: 'asc' },
        take: supportBundleReadPageSize,
      }),
      signal,
    ),
  );
  hash.update(']}');
  return hash.digest('hex');
}

async function appendRowsToHash(
  hash: ReturnType<typeof createHash>,
  rows: AsyncIterable<unknown>,
): Promise<void> {
  let first = true;
  for await (const row of rows) {
    if (!first) hash.update(',');
    hash.update(stableJsonStringify(row));
    first = false;
  }
}

async function* jsonArray<T>(
  rows: AsyncIterable<T>,
  project: (row: T) => unknown,
): AsyncGenerator<string> {
  yield '[';
  let first = true;
  for await (const row of rows) {
    yield first ? '' : ',';
    yield stringify(project(row));
    first = false;
  }
  yield ']';
}

async function* rowsByOffset<T>(
  loadPage: (skip: number) => Promise<readonly T[]>,
  signal: AbortSignal | undefined,
): AsyncGenerator<T> {
  let skip = 0;
  while (true) {
    throwIfAborted(signal);
    const page = await loadPage(skip);
    throwIfAborted(signal);
    if (page.length === 0) return;
    for (const row of page) {
      yield row;
    }
    if (page.length < supportBundleReadPageSize) return;
    skip += page.length;
  }
}

async function* rowsById<T extends { readonly id: string }>(
  loadPage: (afterId: string | null) => Promise<readonly T[]>,
  signal: AbortSignal | undefined,
): AsyncGenerator<T> {
  let afterId: string | null = null;
  while (true) {
    throwIfAborted(signal);
    const page = await loadPage(afterId);
    throwIfAborted(signal);
    if (page.length === 0) return;
    for (const row of page) {
      yield row;
    }
    if (page.length < supportBundleReadPageSize) return;
    afterId = page[page.length - 1]!.id;
  }
}

function stringify(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError('Support bundle snapshot contained an undefined value');
  }
  return serialized;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error('Support bundle generation was cancelled');
  }
}
