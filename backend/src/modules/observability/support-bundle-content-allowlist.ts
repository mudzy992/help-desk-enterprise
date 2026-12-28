import { settingKeys } from '../settings/setting-keys';
import type {
  SettingDefinition,
  SettingsRegistry,
  SettingValue,
} from '../settings/settings.types';

/** Only these fixed diagnostic fields may appear at the snapshot root. */
export const supportBundleConfigSnapshotTopLevelFieldAllowlist = Object.freeze([
  'schemaVersion',
  'capturedAt',
  'settings',
  'inventory',
] as const);

/**
 * The diagnostic inventory contains counts only. Never add row identifiers,
 * names, URLs, free text, form schemas, templates, or playbook content here.
 */
export const supportBundleConfigInventoryFieldAllowlist = Object.freeze([
  'routingRules',
  'businessHoursCalendars',
  'slaProfiles',
  'slaRules',
  'slaEscalationRules',
  'priorityMatrixRules',
  'services',
  'formVersions',
  'organizationalUnits',
  'groups',
  'responseTemplates',
  'playbooks',
] as const);

export type SupportBundleConfigInventory = Readonly<
  Record<(typeof supportBundleConfigInventoryFieldAllowlist)[number], number>
>;

export type SupportBundleConfigSnapshot = {
  readonly schemaVersion: number;
  readonly capturedAt: string;
  readonly settings: Readonly<Record<string, SettingValue>>;
  readonly inventory: SupportBundleConfigInventory;
};

export const supportBundleConfigSnapshotSchemaVersion = 2;

/**
 * W9.18 introduced this allowlist for the support-bundle policy settings.
 * W9.19 reuses it for the narrower diagnostic snapshot: it is an explicit
 * allowlist, not an export of all private/public settings.
 */
export const supportBundleConfigSettingAllowlist = Object.freeze([
  settingKeys.privateObservabilityAuditRetentionDays,
  settingKeys.privateObservabilityRequestLogRetentionDays,
  settingKeys.privateObservabilitySupportBundleEnabled,
  settingKeys.privateObservabilitySupportBundleIncludeConfigSnapshot,
  settingKeys.privateObservabilitySupportBundleIncludeRecentLogs,
  settingKeys.privateObservabilitySupportBundleIncludeAuditExport,
  settingKeys.privateObservabilitySupportBundleRecentLogsMinutes,
] as const);

/**
 * Categories omitted from the default diagnostic snapshot and disclosed in the
 * bundle manifest. A future opt-in export requires a separate review/preview.
 */
export const supportBundleConfigRedactedCategories = Object.freeze([
  'registry-secret-settings',
  'non-allowlisted-settings',
  'configuration-record-identifiers',
  'environment-bound-values',
  'routing-rule-details',
  'sla-calendar-and-rule-details',
  'service-catalog-records',
  'form-schemas-and-content',
  'organizational-unit-and-group-identifiers',
  'response-template-bodies',
  'playbook-content',
] as const);

/** Only known non-secret scalar registry definitions are eligible for export. */
type SupportBundleConfigSettingDefinition = Exclude<
  SettingDefinition,
  { readonly visibility: 'secret' }
> & { readonly valueType: 'boolean' | 'number' };

export function isSupportBundleConfigSettingDefinitionAllowed(
  definition: SettingDefinition | undefined,
): definition is SupportBundleConfigSettingDefinition {
  return (
    definition !== undefined &&
    (definition.visibility === 'public' || definition.visibility === 'private') &&
    (definition.valueType === 'boolean' || definition.valueType === 'number')
  );
}

/**
 * Applies the settings allowlist at every serialization boundary. Registry
 * metadata is authoritative: unknown keys, secrets, strings, and values with a
 * mismatched runtime type fail closed. The current diagnostic policy contains
 * only booleans and numbers, so no arbitrary string/business content is emitted.
 */
export function selectSupportBundleConfigSettings(
  settings: Readonly<Record<string, SettingValue>>,
  registry: SettingsRegistry,
): Readonly<Record<string, SettingValue>> {
  const selected: Record<string, SettingValue> = {};
  for (const key of supportBundleConfigSettingAllowlist) {
    const definition = registry.getDefinition(key);
    if (
      !isSupportBundleConfigSettingDefinitionAllowed(definition) ||
      !Object.hasOwn(settings, key)
    ) {
      continue;
    }
    const value = settings[key]!;
    if (typeof value !== definition.valueType) continue;
    if (typeof value === 'number' && !Number.isFinite(value)) continue;
    selected[key] = value;
  }
  return selected;
}

/**
 * Projects a count summary onto a closed schema and rejects malformed values.
 * This function deliberately does not serialize input objects or ORM rows.
 */
export function selectSupportBundleConfigInventory(
  inventory: Readonly<Record<string, unknown>>,
): SupportBundleConfigInventory {
  const selected: Record<string, number> = {};
  for (const key of supportBundleConfigInventoryFieldAllowlist) {
    const value = inventory[key];
    if (!Number.isSafeInteger(value) || (value as number) < 0) {
      throw new TypeError(`Invalid support-bundle inventory count for ${key}`);
    }
    selected[key] = value as number;
  }
  return selected as SupportBundleConfigInventory;
}

export function createSupportBundleConfigSnapshot(input: {
  readonly capturedAt: Date;
  readonly settings: Readonly<Record<string, SettingValue>>;
  readonly registry: SettingsRegistry;
  readonly inventory: Readonly<Record<string, unknown>>;
}): SupportBundleConfigSnapshot {
  return {
    schemaVersion: supportBundleConfigSnapshotSchemaVersion,
    capturedAt: input.capturedAt.toISOString(),
    settings: selectSupportBundleConfigSettings(input.settings, input.registry),
    inventory: selectSupportBundleConfigInventory(input.inventory),
  };
}
