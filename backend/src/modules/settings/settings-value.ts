import { SettingsError } from './settings.error';
import { assertSettingValueBudget } from './settings-value-budget';
import type { SettingDefinition, SettingValue } from './settings.types';

export function getSettingDefaultValue(
  definition: SettingDefinition,
): SettingValue | undefined {
  if (definition.visibility === 'secret') {
    return undefined;
  }
  return definition.defaultValue;
}

/**
 * W3.89 (`BA-settings-10`): the central budget runs **first**, before the type
 * check's own `assertValue`. Two reasons:
 *
 * 1. every door into this module — `PUT /settings`, the batch route, the CLI,
 *    the install profile, a config-version import — ends up here, so a size
 *    limit placed here cannot be forgotten by one of them;
 * 2. it is reached before the transaction opens (`planSettingWrites`), so an
 *    oversized value never leaves a half-written batch behind.
 *
 * `assertValue` still runs afterwards: the budget says "not bigger than", the
 * definition says "valid at all".
 */
export function validateSettingValue(
  definition: SettingDefinition,
  value: unknown,
): SettingValue {
  const validated = readTypedSettingValue(definition, value);
  assertSettingValueBudget(definition, validated);
  definition.assertValue?.(validated);
  return validated;
}

function readTypedSettingValue(
  definition: SettingDefinition,
  value: unknown,
): SettingValue {
  if (definition.valueType === 'string') {
    if (typeof value !== 'string') {
      throw new SettingsError(`Setting ${definition.key} must be a string`);
    }
    if (
      definition.allowedValues !== undefined &&
      !definition.allowedValues.includes(value)
    ) {
      throw new SettingsError(
        `Setting ${definition.key} must be one of: ${definition.allowedValues.join(', ')}`,
      );
    }
    return value;
  }
  if (definition.valueType === 'number') {
    // W3.89 (`BA-settings-10`): `NaN` is *a number* by `typeof`, so it is left to
    // the central budget together with `Infinity` and `-Infinity` — one rule, one
    // error code, for every definition instead of a per-definition reminder.
    if (typeof value !== 'number') {
      throw new SettingsError(`Setting ${definition.key} must be a number`);
    }
    return value;
  }
  if (typeof value !== 'boolean') {
    throw new SettingsError(`Setting ${definition.key} must be a boolean`);
  }
  return value;
}
