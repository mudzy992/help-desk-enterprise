import type { PrismaService } from '../../common/prisma/prisma.service';
import {
  resolveSettingHelpKey,
  resolveSettingTitleKey,
} from './registry/setting-i18n-keys';
import { requireSettingCategory } from './setting-categories';
import { redactedSecretPlaceholder } from './settings.redaction';
import { isWorkflowOwned, resolveSettingWritePolicy } from './settings-write-policy';
import {
  getSettingDefaultValue,
  validateSettingValue,
} from './settings-value';
import type {
  SettingDefinition,
  SettingRegistryEntry,
  SettingsRegistry,
  SettingValue,
} from './settings.types';

export async function listSettingsRegistry(
  prisma: PrismaService,
  registry: SettingsRegistry,
): Promise<readonly SettingRegistryEntry[]> {
  const storedRows = await prisma.appSetting.findMany({
    select: { key: true, value: true },
  });
  const storedByKey = new Map(
    storedRows.map((row) => [row.key, row.value] as const),
  );
  return registry.definitions.map((definition) =>
    toRegistryEntry(definition, storedByKey),
  );
}

function toRegistryEntry(
  definition: SettingDefinition,
  storedByKey: ReadonlyMap<string, unknown>,
): SettingRegistryEntry {
  const category = requireSettingCategory(definition.categoryId);
  const hasStored = storedByKey.has(definition.key);
  const metadata = {
    titleKey: resolveSettingTitleKey(definition),
    helpKey: resolveSettingHelpKey(definition),
    group: definition.group ?? null,
    requires: definition.requires ? [...definition.requires] : [],
    // W3.55: the screen's flag and the API rule are the same fact now.
    writePolicy: resolveSettingWritePolicy(definition),
    readOnly: isWorkflowOwned(definition),
    ...(definition.inactiveValue === undefined
      ? {}
      : { inactiveValue: definition.inactiveValue }),
  };
  if (definition.visibility === 'secret') {
    return {
      ...metadata,
      key: definition.key,
      description: definition.description,
      categoryId: category.id,
      categoryIcon: category.icon,
      categoryPriority: category.priority,
      valueType: definition.valueType,
      visibility: definition.visibility,
      isRequired: definition.isRequired,
      defaultValue: null,
      value: hasStored ? redactedSecretPlaceholder : null,
      isSet: hasStored,
      allowedValues: definition.allowedValues
        ? [...definition.allowedValues]
        : undefined,
    };
  }
  const resolved = resolveNonSecretValue(definition, storedByKey);
  return {
    ...metadata,
    key: definition.key,
    description: definition.description,
    categoryId: category.id,
    categoryIcon: category.icon,
    categoryPriority: category.priority,
    valueType: definition.valueType,
    visibility: definition.visibility,
    isRequired: definition.isRequired,
    defaultValue: getSettingDefaultValue(definition) ?? null,
    value: resolved,
    isSet: hasStored,
    allowedValues: definition.allowedValues
      ? [...definition.allowedValues]
      : undefined,
  };
}

function resolveNonSecretValue(
  definition: SettingDefinition,
  storedByKey: ReadonlyMap<string, unknown>,
): SettingValue | null {
  const stored = storedByKey.get(definition.key);
  if (stored !== undefined) {
    return validateSettingValue(definition, stored);
  }
  return getSettingDefaultValue(definition) ?? null;
}
