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
import {
  configPackageBudgets,
  configPackageSettingKeyPattern,
  isConfigPackageSettingValue,
  readConfigPackageBudgetViolation,
  type ConfigPackageJsonBudget,
} from './config-package-budgets';
import type { ConfigPackage, PortableConfig } from './config-package.types';

export class ConfigPackageFormatError extends Error {
  /**
   * W3.66: a budget refusal says *which* budget, so the screen can tell "this list is
   * too long" from "this field is not a string" without the operator guessing.
   */
  constructor(
    readonly path: string,
    readonly reason?: string,
  ) {
    super(reason === undefined ? `Invalid config package at ${path}` : `Invalid config package at ${path}: ${reason}`);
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
/**
 * W3.66: every collection declares its own ceiling. `max` is a row of
 * `configPackageBudgets`, never a number at the call site, so the table stays the one
 * place to read (and the one place a test can compare against).
 */
function list<T>(value: unknown, path: string, item: (entry: Obj, path: string) => T, max: number): T[] {
  const entries = arr(value, path);
  if (entries.length > max) throw new ConfigPackageFormatError(path, `more than ${max} entries`);
  return entries.map((entry, position) => item(obj(entry, `${path}[${position}]`), `${path}[${position}]`));
}

/** A string with a field-specific length budget. */
function boundedText(value: unknown, path: string, max: number, allowEmpty = false): string {
  const result = str(value, path, allowEmpty);
  if (result.length > max) throw new ConfigPackageFormatError(path, `longer than ${max} characters`);
  return result;
}

function nullableText(value: unknown, path: string, max: number): string | null {
  if (value === null) return null;
  return boundedText(value, path, max, true);
}

/**
 * W3.66: an embedded JSON value (`weeklyHours`, form `schema`) is bounded on the three
 * axes the finding names - depth, count and string size - inside its own field.
 */
function budgetedJson(value: unknown, path: string, budget: ConfigPackageJsonBudget): JsonValue {
  const violation = readConfigPackageBudgetViolation(value, budget);
  if (violation !== null) throw new ConfigPackageFormatError(path, violation);
  return value as JsonValue;
}

function parseNaturalKeyArray(value: unknown, path: string): string[] {
  const entries = arr(value, path);
  if (entries.length > configPackageBudgets.scopeReferences) {
    throw new ConfigPackageFormatError(path, `more than ${configPackageBudgets.scopeReferences} entries`);
  }
  const values = entries.map((item, index) =>
    boundedText(item, `${path}[${index}]`, configPackageBudgets.referenceLength),
  );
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
    tags.length > configPackageBudgets.templateTags ||
    tags.some((tag) => tag.length === 0 || tag.length > configPackageBudgets.templateTagLength) ||
    new Set(tags).size !== tags.length
  ) {
    throw new ConfigPackageFormatError(path);
  }
  return tags;
}

function parsePortablePlaybookSteps(value: unknown, path: string) {
  const steps = arr(value, path);
  if (steps.length === 0 || steps.length > configPackageBudgets.playbookSteps) {
    throw new ConfigPackageFormatError(path, `not between 1 and ${configPackageBudgets.playbookSteps} steps`);
  }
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
      title: boundedText(step.title, `${stepPath}.title`, configPackageBudgets.nameLength),
      instructions: nullableText(
        step.instructions,
        `${stepPath}.instructions`,
        configPackageBudgets.templateBodyLength,
      ),
      required: bool(step.required, `${stepPath}.required`),
      knowledgeArticle,
      responseTemplate,
    };
  });
}

function nullableReference(value: unknown, path: string): string | null {
  const result = nullableText(value, path, configPackageBudgets.referenceLength);
  if (result !== null && result.trim() === '') throw new ConfigPackageFormatError(path);
  return result;
}

function parseNullableDate(value: unknown, path: string): string | null {
  const result = nstr(value, path);
  if (result !== null && !Number.isFinite(Date.parse(result))) throw new ConfigPackageFormatError(path);
  return result;
}

function parseContent(value: unknown): PortableConfig {
  const budgets = configPackageBudgets;
  const content = obj(value, 'content');
  const settings = parseSettings(content.settings);
  const routing = obj(content.routing, 'content.routing');
  const sla = obj(content.sla, 'content.sla');
  const catalog = obj(content.catalog, 'content.catalog');
  const forms = obj(content.forms, 'content.forms');
  const templates = content.templates === null ? null : obj(content.templates, 'content.templates');
  const scopesRaw = arr(content.scopes, 'content.scopes');
  if (scopesRaw.length > budgets.scopes) {
    throw new ConfigPackageFormatError('content.scopes', `more than ${budgets.scopes} entries`);
  }
  return {
    scopes: scopesRaw.map((scope, i) => boundedText(scope, `content.scopes[${i}]`, budgets.nameLength)),
    settings,
    routing: {
      rules: list(
        routing.rules,
        'content.routing.rules',
        (e, p) => ({
          originUnit: boundedText(e.originUnit, `${p}.originUnit`, budgets.referenceLength),
          service: boundedText(e.service, `${p}.service`, budgets.referenceLength),
          group: boundedText(e.group, `${p}.group`, budgets.referenceLength),
        }),
        budgets.routingRules,
      ),
    },
    sla: {
      calendars: list(
        sla.calendars,
        'content.sla.calendars',
        (e, p) => ({
          key: boundedText(e.key, `${p}.key`, budgets.referenceLength),
          name: boundedText(e.name, `${p}.name`, budgets.nameLength),
          timezone: boundedText(e.timezone, `${p}.timezone`, budgets.timezoneLength),
          weeklyHours: budgetedJson(e.weeklyHours ?? null, `${p}.weeklyHours`, {
            maxDepth: budgets.weeklyHoursDepth,
            maxNodes: budgets.weeklyHoursNodes,
            maxStringLength: budgets.weeklyHoursStringLength,
          }),
          isActive: bool(e.isActive, `${p}.isActive`),
          holidays: list(
            e.holidays,
            `${p}.holidays`,
            (h, hp) => ({
              date: boundedText(h.date, `${hp}.date`, budgets.holidayDateLength),
              name: boundedText(h.name, `${hp}.name`, budgets.holidayNameLength, true),
            }),
            budgets.slaHolidaysPerCalendar,
          ),
        }),
        budgets.slaCalendars,
      ),
      profiles: list(
        sla.profiles,
        'content.sla.profiles',
        (e, p) => ({
          key: boundedText(e.key, `${p}.key`, budgets.referenceLength),
          name: boundedText(e.name, `${p}.name`, budgets.nameLength),
          description: nullableText(e.description, `${p}.description`, budgets.descriptionLength),
          calendar: boundedText(e.calendar, `${p}.calendar`, budgets.referenceLength),
          isActive: bool(e.isActive, `${p}.isActive`),
        }),
        budgets.slaProfiles,
      ),
      rules: list(
        sla.rules,
        'content.sla.rules',
        (e, p) => ({
          profile: boundedText(e.profile, `${p}.profile`, budgets.referenceLength),
          priority: priority(e.priority, `${p}.priority`),
          responseMinutes: int(e.responseMinutes, `${p}.responseMinutes`),
          resolutionMinutes: int(e.resolutionMinutes, `${p}.resolutionMinutes`),
          evaluationOrder: int(e.evaluationOrder, `${p}.evaluationOrder`),
          organizationalUnit: nullableText(e.organizationalUnit, `${p}.organizationalUnit`, budgets.referenceLength),
          service: nullableText(e.service, `${p}.service`, budgets.referenceLength),
        }),
        budgets.slaRules,
      ),
      escalations: list(
        sla.escalations,
        'content.sla.escalations',
        (e, p) => ({
          profile: boundedText(e.profile, `${p}.profile`, budgets.referenceLength),
          triggerOffsetMinutes: int(e.triggerOffsetMinutes, `${p}.triggerOffsetMinutes`),
          targetGroup: nullableText(e.targetGroup, `${p}.targetGroup`, budgets.referenceLength),
          ...(e.targetOnCall !== undefined && bool(e.targetOnCall, `${p}.targetOnCall`) ? { targetOnCall: true } : {}),
        }),
        budgets.slaEscalations,
      ),
      priorityMatrix: list(
        sla.priorityMatrix,
        'content.sla.priorityMatrix',
        (e, p) => ({
          impact: boundedText(e.impact, `${p}.impact`, budgets.nameLength),
          urgency: boundedText(e.urgency, `${p}.urgency`, budgets.nameLength),
          priority: priority(e.priority, `${p}.priority`),
        }),
        budgets.slaPriorityMatrix,
      ),
    },
    catalog: {
      services: list(
        catalog.services,
        'content.catalog.services',
        (e, p) => ({
          slug: boundedText(e.slug, `${p}.slug`, budgets.referenceLength),
          name: boundedText(e.name, `${p}.name`, budgets.nameLength),
          category: boundedText(e.category, `${p}.category`, budgets.referenceLength),
          lifecycle: boundedText(e.lifecycle, `${p}.lifecycle`, budgets.nameLength),
          availability: boundedText(e.availability, `${p}.availability`, budgets.nameLength),
          classification: boundedText(e.classification, `${p}.classification`, budgets.nameLength),
          requiresApproval: bool(e.requiresApproval, `${p}.requiresApproval`),
          isConfidentialDefault: bool(e.isConfidentialDefault, `${p}.isConfidentialDefault`),
          autoAssignStrategy: boundedText(e.autoAssignStrategy, `${p}.autoAssignStrategy`, budgets.nameLength),
          slaProfile: nullableText(e.slaProfile, `${p}.slaProfile`, budgets.referenceLength),
          policyPack: nullableText(e.policyPack, `${p}.policyPack`, budgets.referenceLength),
        }),
        budgets.catalogServices,
      ),
    },
    forms: {
      versions: list(
        forms.versions,
        'content.forms.versions',
        (e, p) => ({
          service: boundedText(e.service, `${p}.service`, budgets.referenceLength),
          version: int(e.version, `${p}.version`),
          schema: budgetedJson(e.schema ?? null, `${p}.schema`, {
            maxDepth: budgets.formSchemaDepth,
            maxNodes: budgets.formSchemaNodes,
            maxStringLength: budgets.formSchemaStringLength,
            maxKeysPerObject: budgets.formSchemaKeysPerObject,
          }),
          status: boundedText(e.status, `${p}.status`, budgets.nameLength),
        }),
        budgets.formVersions,
      ),
    },
    templates:
      templates === null
        ? null
        : {
            responseTemplates: list(
              templates.responseTemplates,
              'content.templates.responseTemplates',
              (e, p) => {
                const kind = boundedText(e.kind, `${p}.kind`, budgets.nameLength);
                if (!responseTemplateKinds.has(kind)) throw new ConfigPackageFormatError(`${p}.kind`);
                const tags = parseTemplateTags(e.tags, `${p}.tags`);
                const deletedAt = parseNullableDate(e.deletedAt, `${p}.deletedAt`);
                return {
                  name: boundedText(e.name, `${p}.name`, budgets.nameLength),
                  bodyBs: boundedText(e.bodyBs, `${p}.bodyBs`, budgets.templateBodyLength, true),
                  bodyEn: nullableText(e.bodyEn, `${p}.bodyEn`, budgets.templateBodyLength),
                  kind,
                  tags,
                  isActive: bool(e.isActive, `${p}.isActive`),
                  deletedAt,
                  ...(e.scope === undefined
                    ? {}
                    : {
                        scope: parsePortableTemplateScope(e.scope, `${p}.scope`),
                      }),
                };
              },
              budgets.responseTemplates,
            ),
            playbooks: list(
              templates.playbooks,
              'content.templates.playbooks',
              (e, p) => {
                const version = e.version === undefined ? undefined : int(e.version, `${p}.version`);
                if (version !== undefined && version < 1) {
                  throw new ConfigPackageFormatError(`${p}.version`);
                }
                const deletedAt = parseNullableDate(e.deletedAt, `${p}.deletedAt`);
                return {
                  name: boundedText(e.name, `${p}.name`, budgets.nameLength),
                  description: nullableText(e.description, `${p}.description`, budgets.descriptionLength),
                  isActive: bool(e.isActive, `${p}.isActive`),
                  deletedAt,
                  ...(version === undefined ? {} : { version }),
                  ...(e.scope === undefined
                    ? {}
                    : {
                        scope: parsePortablePlaybookScope(e.scope, `${p}.scope`),
                      }),
                  ...(e.steps === undefined
                    ? {}
                    : {
                        steps: parsePortablePlaybookSteps(e.steps, `${p}.steps`),
                      }),
                };
              },
              budgets.playbooks,
            ),
          },
  };
}

/**
 * W3.66: settings were copied into the snapshot as whatever JSON the file carried.
 *
 * The registry stores a `string | number | boolean` under a `private.*` / `public.*`
 * key; a package could put an object, an array, `NaN`-shaped garbage or a 4-MB string
 * there and it travelled into the plan, the version row and the audit provenance. The
 * shape is now checked where it enters.
 */
function parseSettings(value: unknown): Record<string, SettingValue> {
  const budgets = configPackageBudgets;
  const raw = obj(value, 'content.settings');
  const entries = Object.entries(raw);
  if (entries.length > budgets.settingsEntries) {
    throw new ConfigPackageFormatError('content.settings', `more than ${budgets.settingsEntries} entries`);
  }
  const settings: Record<string, SettingValue> = {};
  for (const [key, setting] of entries) {
    const path = `content.settings.${key}`;
    if (key.length > budgets.settingKeyLength || !configPackageSettingKeyPattern.test(key)) {
      throw new ConfigPackageFormatError(path, 'not a setting key this installation can apply');
    }
    if (!isConfigPackageSettingValue(setting)) {
      throw new ConfigPackageFormatError(path, 'not a string, number or boolean');
    }
    if (typeof setting === 'string' && setting.length > budgets.settingStringLength) {
      throw new ConfigPackageFormatError(path, `longer than ${budgets.settingStringLength} characters`);
    }
    settings[key] = setting;
  }
  return settings;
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
  const signature =
    root.signature === null || root.signature === undefined
      ? null
      : boundedText(root.signature, 'signature', 64);
  if (signature !== null && !/^[0-9a-f]{64}$/.test(signature)) throw new ConfigPackageFormatError('signature');
  const checksum = boundedText(root.checksum, 'checksum', 64);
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
    appVersion: boundedText(root.appVersion, 'appVersion', configPackageBudgets.nameLength, true),
    sourceEnvironment: boundedText(
      root.sourceEnvironment,
      'sourceEnvironment',
      configPackageBudgets.nameLength,
      true,
    ),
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
