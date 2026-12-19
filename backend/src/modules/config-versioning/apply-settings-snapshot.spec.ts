import type { Prisma } from '../../generated/prisma/client';
import type { SettingsRegistry } from '../settings/settings.types';
import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import { applySettingsSnapshot } from './apply-settings-snapshot';
import { ConfigSettingsUpsertConflictError } from './config-settings-upsert-conflict';

const settingKey = 'public.config-versioning-lock-test';

describe('applySettingsSnapshot settings-write serialization', () => {
  it('takes the settings revision lock before the first snapshot upsert', async () => {
    const operations: string[] = [];
    const transaction = {
      $queryRaw: jest.fn(async (strings: TemplateStringsArray) => {
        operations.push(strings.join('').includes('FOR UPDATE') ? 'settings-lock' : 'raw-query');
        return [{ revision: 4n }];
      }),
      configRevision: {
        findUnique: jest.fn(async () => {
          operations.push('read-revision');
          return { revision: 4n };
        }),
        upsert: jest.fn(async () => {
          operations.push('bump-revision');
          return { revision: 5n };
        }),
      },
      appSetting: {
        upsert: jest.fn(async () => {
          operations.push('app-setting-upsert');
          return {};
        }),
      },
    } as unknown as Prisma.TransactionClient;
    const definition = {
      key: settingKey,
      description: 'Lock-order regression test',
      visibility: 'public',
    };
    const registry = {
      getDefinition: jest.fn(() => definition),
    } as unknown as SettingsRegistry;
    const snapshot = createConfigSnapshotFixture({
      settings: { [settingKey]: true },
    });

    await applySettingsSnapshot(transaction, snapshot, registry);

    expect(operations).toEqual([
      'settings-lock',
      'read-revision',
      'app-setting-upsert',
      'bump-revision',
    ]);
    expect(transaction.appSetting.upsert).toHaveBeenCalledTimes(1);
  });

  it('tags the exact setting and lock revision when an AppSetting.key collision occurs', async () => {
    const originalError = Object.assign(new Error('unique constraint'), {
      code: 'P2002',
      meta: { target: ['key'] },
    });
    const transaction = {
      $queryRaw: jest.fn(async () => [{ revision: 12n }]),
      configRevision: {
        findUnique: jest.fn(async () => ({ revision: 12n })),
        upsert: jest.fn(),
      },
      appSetting: {
        upsert: jest.fn().mockRejectedValue(originalError),
      },
    } as unknown as Prisma.TransactionClient;
    const definition = {
      key: settingKey,
      description: 'Conflict diagnostic test',
      visibility: 'public',
    };
    const registry = {
      getDefinition: jest.fn(() => definition),
    } as unknown as SettingsRegistry;
    const snapshot = createConfigSnapshotFixture({
      settings: { [settingKey]: true },
    });

    const application = applySettingsSnapshot(transaction, snapshot, registry);
    await expect(application).rejects.toBeInstanceOf(ConfigSettingsUpsertConflictError);
    await expect(application).rejects.toMatchObject({
      settingKey,
      settingsLockAcquired: true,
      settingsRevision: 12n,
      originalError,
      code: 'CONFIG_APPLY_FAILED',
    });
    expect(transaction.configRevision.upsert).not.toHaveBeenCalled();
  });
});
