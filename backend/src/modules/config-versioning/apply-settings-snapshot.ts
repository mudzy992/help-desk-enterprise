import { invalidateSharedSettingsSnapshot } from '../settings/settings-snapshot';
import type { Prisma } from '../../generated/prisma/client';
import { mapVisibilityToPersistence } from '../settings/settings.persistence-map';
import { bumpSettingsRevision } from '../settings/settings-revision';
import type { SettingsRegistry } from '../settings/settings.types';
import type { ConfigSnapshot } from './config-versioning.types';

export async function applySettingsSnapshot(
  transaction: Prisma.TransactionClient,
  snapshot: ConfigSnapshot,
  registry: SettingsRegistry,
): Promise<void> {
  for (const [key, value] of Object.entries(snapshot.settings)) {
    const definition = registry.getDefinition(key);
    if (definition === undefined || definition.visibility === 'secret') {
      continue;
    }
    const persistence = mapVisibilityToPersistence(definition.visibility);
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
    invalidateSharedSettingsSnapshot();
  }
  // W3.25 (`BA-settings-02`): a config restore is one change, not one per key -
  // and it must move the revision, or an instance that cached the old package
  // would keep serving it.
  await bumpSettingsRevision(transaction);
}
