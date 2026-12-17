import { invalidateSharedSettingsSnapshot } from '../settings/settings-snapshot';
import { mapVisibilityToPersistence } from '../settings/settings.persistence-map';
import { bumpSettingsRevision } from '../settings/settings-revision';
import { lockSettingsWrites } from '../settings/settings-write-lock';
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
  // Install workflows share the same settings namespace as the registry and
  // config-version activation. Serialize before the first AppSetting write so a
  // first-time install value cannot race a snapshot upsert on the unique key.
  await lockSettingsWrites(transaction);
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
  // W3.25 (`BA-settings-02`): the wizard's writes are settings writes too; the
  // revision moves with them so a second instance does not keep the pre-install
  // policy. The caller's transaction owns both the row and the counter.
  if (transaction.configRevision !== undefined) {
    await bumpSettingsRevision(transaction as never);
  }
  invalidateSharedSettingsSnapshot();
}
