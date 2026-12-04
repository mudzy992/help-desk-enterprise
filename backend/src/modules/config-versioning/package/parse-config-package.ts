import type { TicketPriority } from '../../../generated/prisma/enums';
import type { JsonValue } from '../../change-log/change-log.types';
import type { SettingValue } from '../../settings/settings.types';
import {
  configPackageFormat,
  configPackageIdentityFormatVersion,
} from './config-package.constants';
import {
  configPackageSigningKeyIdPattern,
  isSupportedConfigPackageFormatVersion,
} from './config-package-integrity';
import { assertConfigPackageStructure, ConfigPackageStructureError } from './assert-package-structure';
import type { ConfigPackage, PortableConfig } from './config-package.types';

export class ConfigPackageFormatError extends Error {
  constructor(readonly path: string) {
    super(`Invalid config package at ${path}`);
  }
}

const priorities = new Set(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
const responseTemplateKinds = new Set(['REPLY', 'INTERNAL', 'ANY']);
const playbookStepKeyPattern = /^[A-Za-z0-9_-]{1,64}$/u;

type Obj = Record<string, unknown>;
const isObject = (value: unknown): value is Obj =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function obj(value: unknown, path: string): Obj {
  if (!isObject(value)) throw new ConfigPackageFormatError(path);
  return value;
}
function arr(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new ConfigPackageFormatError(path);
  return value;
}
function str(value: unknown, path: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && value.trim() === '')) throw new ConfigPackageFormatError(path);
  return value;
}
function nstr(value: unknown, path: string): string | null {
  return value === null ? null : str(value, path, true);
}
function bool(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') throw new ConfigPackageFormatError(path);
  return value;
}
function int(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new ConfigPackageFormatError(path);
  return value;
}
function priority(value: unknown, path: string): TicketPriority {
  if (typeof value !== 'string' || !priorities.has(value)) throw new ConfigPackageFormatError(path);
  return value as TicketPriority;
}
function list<T>(value: unknown, path: string, item: (entry: Obj, path: string) => T): T[] {
  return arr(value, path).map((entry, position) => item(obj(entry, `${path}[${position}]`), `${path}[${position}]`));
}

function parseNaturalKeyArray(value: unknown, path: string): string[] {
  const values = arr(value, path).map((item, index) => str(item, `${path}[${index}]`));
  if (new Set(values).size !== values.length) throw new ConfigPackageFormatError(path);
  return values;
}

function parsePortableTemplateScope(value: unknown, path: string) {
  const scope = obj(value, path);
  return {
    services: parseNaturalKeyArray(scope.services, `${path}.services`),
    categories: parseNaturalKeyArray(scope.categories, `${path}.categories`),
    groups: parseNaturalKeyArray(scope.groups, `${path}.groups`),
  };
}

function parsePortablePlaybookScope(value: unknown, path: string) {
  const scope = obj(value, path);
  return {
    services: parseNaturalKeyArray(scope.services, `${path}.services`),
    categories: parseNaturalKeyArray(scope.categories, `${path}.categories`),
  };
}

function parseTemplateTags(value: unknown, path: string): string[] {
  const tags = arr(value, path).map((item, index) => str(item, `${path}[${index}]`));
  if (
    tags.length > 10 ||
    tags.some((tag) => tag.length === 0 || tag.length > 40) ||
    new Set(tags).size !== tags.length
  ) {
    throw new ConfigPackageFormatError(path);
  }
  return tags;
}

function parsePortablePlaybookSteps(value: unknown, path: string) {
  const steps = arr(value, path);
  if (steps.length === 0 || steps.length > 50) throw new ConfigPackageFormatError(path);
  const keys = new Set<string>();
  return steps.map((raw, index) => {
    const stepPath = `${path}[${index}]`;
    const step = obj(raw, stepPath);
    const stepKey = str(step.stepKey, `${stepPath}.stepKey`);
    const position = int(step.position, `${stepPath}.position`);
    const knowledgeArticle = nullableReference(step.knowledgeArticle, `${stepPath}.knowledgeArticle`);
    const responseTemplate = nullableReference(step.responseTemplate, `${stepPath}.responseTemplate`);
    if (
      !playbookStepKeyPattern.test(stepKey) ||
      keys.has(stepKey) ||
      position !== index
    ) {
      throw new ConfigPackageFormatError(stepPath);
    }
    keys.add(stepKey);
    return {
      stepKey,
      position,
      title: str(step.title, `${stepPath}.title`),
      instructions: nstr(step.instructions, `${stepPath}.instructions`),
      required: bool(step.required, `${stepPath}.required`),
      knowledgeArticle,
      responseTemplate,
    };
  });
}

function nullableReference(value: unknown, path: string): string | null {
  const result = nstr(value, path);
  if (result !== null && result.trim() === '') throw new ConfigPackageFormatError(path);
  return result;
}

function parseNullableDate(value: unknown, path: string): string | null {
  const result = nstr(value, path);
  if (result !== null && !Number.isFinite(Date.parse(result))) throw new ConfigPackageFormatError(path);
  return result;
}

function parseContent(value: unknown): PortableConfig {
  const content = obj(value, 'content');
  const settingsRaw = obj(content.settings, 'content.settings');
  const settings: Record<string, SettingValue> = {};
  for (const [key, setting] of Object.entries(settingsRaw)) {
    settings[key] = setting as SettingValue;
  }
  const routing = obj(content.routing, 'content.routing');
  const sla = obj(content.sla, 'content.sla');
  const catalog = obj(content.catalog, 'content.catalog');
  const forms = obj(content.forms, 'content.forms');
  const templates = content.templates === null ? null : obj(content.templates, 'content.templates');
  return {
    scopes: arr(content.scopes, 'content.scopes').map((scope, i) => str(scope, `content.scopes[${i}]`)),
    settings,
    routing: {
      rules: list(routing.rules, 'content.routing.rules', (e, p) => ({
        originUnit: str(e.originUnit, `${p}.originUnit`),
        service: str(e.service, `${p}.service`),
        group: str(e.group, `${p}.group`),
      })),
    },
    sla: {
      calendars: list(sla.calendars, 'content.sla.calendars', (e, p) => ({
        key: str(e.key, `${p}.key`),
        name: str(e.name, `${p}.name`),
        timezone: str(e.timezone, `${p}.timezone`),
        weeklyHours: (e.weeklyHours ?? null) as JsonValue,
        isActive: bool(e.isActive, `${p}.isActive`),
        holidays: list(e.holidays, `${p}.holidays`, (h, hp) => ({
          date: str(h.date, `${hp}.date`),
          name: str(h.name, `${hp}.name`, true),
        })),
      })),
      profiles: list(sla.profiles, 'content.sla.profiles', (e, p) => ({
        key: str(e.key, `${p}.key`),
        name: str(e.name, `${p}.name`),
        description: nstr(e.description, `${p}.description`),
        calendar: str(e.calendar, `${p}.calendar`),
        isActive: bool(e.isActive, `${p}.isActive`),
      })),
      rules: list(sla.rules, 'content.sla.rules', (e, p) => ({
        profile: str(e.profile, `${p}.profile`),
        priority: priority(e.priority, `${p}.priority`),
        responseMinutes: int(e.responseMinutes, `${p}.responseMinutes`),
        resolutionMinutes: int(e.resolutionMinutes, `${p}.resolutionMinutes`),
        evaluationOrder: int(e.evaluationOrder, `${p}.evaluationOrder`),
        organizationalUnit: nstr(e.organizationalUnit, `${p}.organizationalUnit`),
        service: nstr(e.service, `${p}.service`),
      })),
      escalations: list(sla.escalations, 'content.sla.escalations', (e, p) => ({
        profile: str(e.profile, `${p}.profile`),
        triggerOffsetMinutes: int(e.triggerOffsetMinutes, `${p}.triggerOffsetMinutes`),
        targetGroup: nstr(e.targetGroup, `${p}.targetGroup`),
        ...(e.targetOnCall !== undefined && bool(e.targetOnCall, `${p}.targetOnCall`) ? { targetOnCall: true } : {}),
      })),
      priorityMatrix: list(sla.priorityMatrix, 'content.sla.priorityMatrix', (e, p) => ({
        impact: str(e.impact, `${p}.impact`),
        urgency: str(e.urgency, `${p}.urgency`),
        priority: priority(e.priority, `${p}.priority`),
      })),
    },
    catalog: {
      services: list(catalog.services, 'content.catalog.services', (e, p) => ({
        slug: str(e.slug, `${p}.slug`),
        name: str(e.name, `${p}.name`),
        category: str(e.category, `${p}.category`),
        lifecycle: str(e.lifecycle, `${p}.lifecycle`),
        availability: str(e.availability, `${p}.availability`),
        classification: str(e.classification, `${p}.classification`),
        requiresApproval: bool(e.requiresApproval, `${p}.requiresApproval`),
        isConfidentialDefault: bool(e.isConfidentialDefault, `${p}.isConfidentialDefault`),
        autoAssignStrategy: str(e.autoAssignStrategy, `${p}.autoAssignStrategy`),
        slaProfile: nstr(e.slaProfile, `${p}.slaProfile`),
        policyPack: nstr(e.policyPack, `${p}.policyPack`),
      })),
    },
    forms: {
      versions: list(forms.versions, 'content.forms.versions', (e, p) => ({
        service: str(e.service, `${p}.service`),
        version: int(e.version, `${p}.version`),
        schema: (e.schema ?? null) as JsonValue,
        status: str(e.status, `${p}.status`),
      })),
    },
    templates:
      templates === null
        ? null
        : {
            responseTemplates: list(templates.responseTemplates, 'content.templates.responseTemplates', (e, p) => {
              const kind = str(e.kind, `${p}.kind`);
              if (!responseTemplateKinds.has(kind)) throw new ConfigPackageFormatError(`${p}.kind`);
              const tags = parseTemplateTags(e.tags, `${p}.tags`);
              const deletedAt = parseNullableDate(e.deletedAt, `${p}.deletedAt`);
              return {
                name: str(e.name, `${p}.name`),
                bodyBs: str(e.bodyBs, `${p}.bodyBs`, true),
                bodyEn: nstr(e.bodyEn, `${p}.bodyEn`),
                kind,
                tags,
                isActive: bool(e.isActive, `${p}.isActive`),
                deletedAt,
                ...(e.scope === undefined
                  ? {}
                  : { scope: parsePortableTemplateScope(e.scope, `${p}.scope`) }),
              };
            }),
            playbooks: list(templates.playbooks, 'content.templates.playbooks', (e, p) => {
              const version = e.version === undefined ? undefined : int(e.version, `${p}.version`);
              if (version !== undefined && version < 1) throw new ConfigPackageFormatError(`${p}.version`);
              const deletedAt = parseNullableDate(e.deletedAt, `${p}.deletedAt`);
              return {
                name: str(e.name, `${p}.name`),
                description: nstr(e.description, `${p}.description`),
                isActive: bool(e.isActive, `${p}.isActive`),
                deletedAt,
                ...(version === undefined ? {} : { version }),
                ...(e.scope === undefined
                  ? {}
                  : { scope: parsePortablePlaybookScope(e.scope, `${p}.scope`) }),
                ...(e.steps === undefined
                  ? {}
                  : { steps: parsePortablePlaybookSteps(e.steps, `${p}.steps`) }),
              };
            }),
          },
  };
}

/** `2026-10-01T00:00:00.000Z` — exactly what the exporter writes. */
const exportedAtPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const packageIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * W3.65: `exportedAt` was any non-empty string, so "exported yesterday" and
 * "exported in 1970" and "exported whenever the author liked" were the same to the
 * freshness policy. It is now the exporter's own format, parsed back to prove it is a
 * real instant: `2026-02-30T…` matches the shape and must still be refused.
 */
function exportedAt(value: unknown, path: string): string {
  const text = str(value, path);
  if (!exportedAtPattern.test(text)) throw new ConfigPackageFormatError(path);
  const parsed = new Date(text);
  // Round-trip, because `Date.parse("2026-02-30T00:00:00.000Z")` silently means
  // March 2nd: a shape check alone accepts dates that do not exist.
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== text) {
    throw new ConfigPackageFormatError(path);
  }
  return text;
}

/** Strict structural parse of an uploaded package; integrity is checked separately. */
export function parseConfigPackage(value: unknown): ConfigPackage {
  // W3.65: bounds first — the semantic parser below is where an adversarial document
  // used to turn into an unbounded amount of work.
  try {
    assertConfigPackageStructure(value);
  } catch (error) {
    if (error instanceof ConfigPackageStructureError) {
      throw new ConfigPackageFormatError(error.path);
    }
    throw error;
  }
  const root = obj(value, '$');
  if (root.format !== configPackageFormat) throw new ConfigPackageFormatError('format');
  const formatVersion = int(root.formatVersion, 'formatVersion');
  if (!isSupportedConfigPackageFormatVersion(formatVersion)) {
    throw new ConfigPackageFormatError('formatVersion');
  }
  const signature = root.signature === null || root.signature === undefined ? null : str(root.signature, 'signature');
  if (signature !== null && !/^[0-9a-f]{64}$/.test(signature)) throw new ConfigPackageFormatError('signature');
  const checksum = str(root.checksum, 'checksum');
  if (!/^[0-9a-f]{64}$/.test(checksum)) throw new ConfigPackageFormatError('checksum');
  // W3.65: the identity fields exist exactly from format 2 on. A v1 file must not
  // smuggle them in (they are outside its checksum) and a v2 file must not omit them.
  const identity = formatVersion >= configPackageIdentityFormatVersion;
  if (!identity && (root.packageId !== undefined || root.signatureKeyId !== undefined)) {
    // W3.65: those fields are outside the v1 checksum, so accepting them would let a
    // file claim an identity (and a key) that nobody signed for.
    throw new ConfigPackageFormatError('packageId');
  }
  const packageId = identity ? str(root.packageId, 'packageId') : null;
  if (packageId !== null && !packageIdPattern.test(packageId)) {
    throw new ConfigPackageFormatError('packageId');
  }
  const signatureKeyId = identity ? nstr(root.signatureKeyId, 'signatureKeyId') : null;
  if (signatureKeyId !== null && !configPackageSigningKeyIdPattern.test(signatureKeyId)) {
    throw new ConfigPackageFormatError('signatureKeyId');
  }
  // W3.65: a version number is a positive counter; 0, -4 and 1e9 were all accepted and
  // went straight into the provenance of a new draft.
  const sourceVersion = int(root.sourceVersion, 'sourceVersion');
  if (sourceVersion < 1 || sourceVersion > 2_147_483_647) {
    throw new ConfigPackageFormatError('sourceVersion');
  }
  return {
    format: configPackageFormat,
    formatVersion,
    appVersion: str(root.appVersion, 'appVersion', true),
    sourceEnvironment: str(root.sourceEnvironment, 'sourceEnvironment', true),
    sourceVersion,
    exportedAt: exportedAt(root.exportedAt, 'exportedAt'),
    includesEnvironmentBound: bool(root.includesEnvironmentBound, 'includesEnvironmentBound'),
    ...(packageId === null ? {} : { packageId }),
    ...(identity ? { signatureKeyId } : {}),
    content: parseContent(root.content),
    checksum,
    signature,
  };
}
