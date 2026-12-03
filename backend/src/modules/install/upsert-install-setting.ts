import { invalidateSharedSettingsSnapshot } from '../settings/settings-snapshot';
import { mapVisibilityToPersistence } from '../settings/settings.persistence-map';
import { toStoredSettingValue } from '../settings/settings-secret-storage';
import { validateSettingValue } from '../settings/settings-value';
import type { SettingDefinition, SettingValue } from '../settings/settings.types';
import type { InstallSettingsWriteTransaction } from './install-complete.types';

export async function upsertInstallSetting(
  transaction: InstallSettingsWriteTransaction,
  definition: SettingDefinition,
  value: SettingValue,
): Promise<void> {
  const persistence = mapVisibilityToPersistence(definition.visibility);
  const validated = validateSettingValue(definition, value);
  // W3.24: the install wizard writes the JWT signing secret, the SMTP password
  // and the directory bind credentials - all of them go to the database
  // encrypted, exactly like a settings-screen write.
  const storedValue = toStoredSettingValue(definition, validated);
  await transaction.appSetting.upsert({
    where: { key: definition.key },
    create: {
      key: definition.key,
      value: storedValue,
      scope: persistence.scope,
      isSecret: persistence.isSecret,
      description: definition.description,
    },
    update: {
      value: storedValue,
      scope: persistence.scope,
      isSecret: persistence.isSecret,
      description: definition.description,
    },
  });
    invalidateSharedSettingsSnapshot();
}
