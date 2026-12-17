import type { Prisma } from '../../generated/prisma/client';
import type { SettingsRegistry } from '../settings/settings.types';
import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import { applySettingsSnapshot } from './apply-settings-snapshot';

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
});
