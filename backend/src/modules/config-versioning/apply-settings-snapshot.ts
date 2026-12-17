import { invalidateSharedSettingsSnapshot } from '../settings/settings-snapshot';
import type { Prisma } from '../../generated/prisma/client';
import { mapVisibilityToPersistence } from '../settings/settings.persistence-map';
import { bumpSettingsRevision } from '../settings/settings-revision';
import { lockSettingsWrites } from '../settings/settings-write-lock';
import type { SettingsRegistry } from '../settings/settings.types';
import {
  ConfigSettingsUpsertConflictError,
  isAppSettingKeyUniqueViolation,
} from './config-settings-upsert-conflict';
import type { ConfigSnapshot } from './config-versioning.types';

export async function applySettingsSnapshot(
  transaction: Prisma.TransactionClient,
  snapshot: ConfigSnapshot,
  registry: SettingsRegistry,
): Promise<void> {
  // W3.26: activation holds the config-activation lock; take the same revision-row
  // lock as ordinary settings writers before touching AppSetting. A P2002 here
  // means another writer still won the unique-key race (for example, a legacy or
  // out-of-band writer that does not participate in the settings lock). Preserve
  // the exact key and lock revision so the outer transaction can retry once and
  // the production log identifies the collision without logging the setting value.
  const settingsLock = await lockSettingsWrites(transaction);

  for (const [key, value] of Object.entries(snapshot.settings)) {
    const definition = registry.getDefinition(key);
    if (definition === undefined || definition.visibility === 'secret') {
      continue;
    }
    const persistence = mapVisibilityToPersistence(definition.visibility);
    try {
      await transaction.appSetting.upsert({
        where: { key },
        create: {
          key,
          value: value as Prisma.InputJsonValue,
          scope: persistence.scope,
          isSecret: persistence.isSecret,
          description: definition.description,
        },
        update: {
          value: value as Prisma.InputJsonValue,
          scope: persistence.scope,
          isSecret: persistence.isSecret,
          description: definition.description,
        },
      });
    } catch (error) {
      if (isAppSettingKeyUniqueViolation(error)) {
        throw new ConfigSettingsUpsertConflictError(
          key,
          settingsLock.locked,
          settingsLock.revision,
          error,
        );
      }
      throw error;
    }
    invalidateSharedSettingsSnapshot();
  }
  // W3.25 (`BA-settings-02`): a config restore is one change, not one per key -
  // and it must move the revision, or an instance that cached the old package
  // would keep serving it.
  await bumpSettingsRevision(transaction);
}
