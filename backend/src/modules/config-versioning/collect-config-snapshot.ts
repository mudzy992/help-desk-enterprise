import { PrismaService } from '../../common/prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { computeCatalogStateHash } from './catalog-state-hash';
import {
  mergeSettingRecords,
  routingConfigurationFromSettings,
  toFormVersionSnapshot,
  toIsoDate,
  toJsonValue,
  toServiceSnapshot,
} from './serialize-config-snapshot';
import type { ConfigSnapshot } from './config-versioning.types';
import { configApplyDomainsForScopes } from './config-versioning-scopes';
import { projectConfigSnapshotToScopes } from './project-config-snapshot-to-scopes';

export async function collectConfigSnapshot(
  prisma: PrismaService,
  settingsService: SettingsService,
  scopes: readonly string[],
  capturedAt = new Date().toISOString(),
): Promise<ConfigSnapshot> {
  const [publicSettings, privateSettings] = await Promise.all([
    settingsService.getPublicSettings(),
    settingsService.getPrivateSettings(),
  ]);
  const settings = mergeSettingRecords(publicSettings, privateSettings);
  const [rules, calendars, profiles, slaRules, escalations, matrix, services, forms, units, groups] =
    await Promise.all([
      prisma.routingRule.findMany({
        orderBy: [{ serviceId: 'asc' }, { originUnitId: 'asc' }],
      }),
      prisma.businessHoursCalendar.findMany({
        include: { holidays: { orderBy: { date: 'asc' } } },
        orderBy: { name: 'asc' },
      }),
      prisma.slaProfile.findMany({ orderBy: { name: 'asc' } }),
      prisma.slaRule.findMany({ orderBy: { evaluationOrder: 'asc' } }),
      prisma.slaEscalationRule.findMany(),
      prisma.priorityMatrixRule.findMany(),
      prisma.service.findMany({ orderBy: { name: 'asc' } }),
      prisma.formVersion.findMany({
        orderBy: [{ serviceId: 'asc' }, { version: 'asc' }],
      }),
      prisma.organizationalUnit.findMany({
        select: { id: true, parentId: true, ouPath: true },
        orderBy: { ouPath: 'asc' },
      }),
      prisma.group.findMany({ select: { id: true }, orderBy: { id: 'asc' } }),
    ]);
  const [responseTemplates, playbooks] = await Promise.all([
    prisma.responseTemplate.findMany({
      where: { ownerUserId: null },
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
      orderBy: { id: 'asc' },
    }),
    prisma.playbook.findMany({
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
      orderBy: { id: 'asc' },
    }),
  ]);
  // W3.29 (`BA-config-versioning-06`): a snapshot carries what its scope owns, and
  // nothing else. Before this, a settings-only installation still captured routing,
  // SLA, catalog and templates - rows it will never apply, which then travelled
  // into exports and packages as if the version managed them.
  const collected = {
    schemaVersion: 1,
    capturedAt,
    scopes,
    rollbackOfVersion: null,
    catalogStateHash: computeCatalogStateHash(services, forms),
    settings,
    routing: {
      rules: rules.map((rule) => ({
        id: rule.id,
        originUnitId: rule.originUnitId,
        serviceId: rule.serviceId,
        groupId: rule.groupId,
      })),
      configuration: routingConfigurationFromSettings(settings),
    },
    sla: {
      calendars: calendars.map((calendar) => ({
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
      })),
      profiles: profiles.map((profile) => ({
        id: profile.id,
        key: profile.key,
        name: profile.name,
        description: profile.description,
        calendarId: profile.calendarId,
        isActive: profile.isActive,
      })),
      rules: slaRules.map((rule) => ({
        id: rule.id,
        slaProfileId: rule.slaProfileId,
        priority: rule.priority,
        responseMinutes: rule.responseMinutes,
        resolutionMinutes: rule.resolutionMinutes,
        evaluationOrder: rule.evaluationOrder,
        organizationalUnitId: rule.organizationalUnitId,
        serviceId: rule.serviceId,
      })),
      escalations: escalations.map((rule) => ({
        id: rule.id,
        slaProfileId: rule.slaProfileId,
        triggerOffsetMinutes: rule.triggerOffsetMinutes,
        targetGroupId: rule.targetGroupId,
        ...(rule.targetOnCall ? { targetOnCall: true } : {}),
      })),
      priorityMatrix: matrix.map((rule) => ({
        id: rule.id,
        impact: rule.impact,
        urgency: rule.urgency,
        priority: rule.priority,
      })),
    },
    catalog: {
      services: services.map(toServiceSnapshot),
    },
    forms: {
      versions: forms.map(toFormVersionSnapshot),
    },
    references: {
      organizationalUnits: units,
      groups,
    },
    templates: {
      responseTemplates: responseTemplates.map((template) => ({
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
          categoryIds: template.categories.map(({ categoryId }) => categoryId).sort(),
          groupIds: template.groups.map(({ groupId }) => groupId).sort(),
        },
      })),
      playbooks: playbooks.map((playbook) => ({
        id: playbook.id,
        name: playbook.name,
        description: playbook.description,
        isActive: playbook.isActive,
        version: playbook.version,
        deletedAt: playbook.deletedAt?.toISOString() ?? null,
        scope: {
          serviceIds: playbook.services.map(({ serviceId }) => serviceId).sort(),
          categoryIds: playbook.categories.map(({ categoryId }) => categoryId).sort(),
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
      })),
    },
  };
  const domains = configApplyDomainsForScopes(scopes);
  const projected = projectConfigSnapshotToScopes(
    collected as ConfigSnapshot,
    domains,
  );
  return domains.includes('catalog')
    ? projected
    : { ...projected, catalogStateHash: undefined };
}
