import { applicationSettings } from '../settings/definitions/application-settings';
import { settingKeys } from '../settings/setting-keys';
import type { InstallSettingsWriteTransaction } from './install-complete.types';
import { upsertInstallSetting } from './upsert-install-setting';

describe('upsertInstallSetting settings-write serialization', () => {
  it('takes the shared settings lock before upsert and revision bump', async () => {
    const operations: string[] = [];
    const transaction: Record<string, unknown> = {
      $queryRaw: jest.fn(async function (
        this: unknown,
        strings: TemplateStringsArray,
      ) {
        expect(this).toBe(transaction);
        expect(strings.join('')).toContain('FOR UPDATE');
        operations.push('settings-lock');
        return [{ revision: 7n }];
      }),
      configRevision: {
        findUnique: jest.fn(async () => {
          operations.push('read-revision');
          return { revision: 7n };
        }),
        upsert: jest.fn(async () => {
          operations.push('bump-revision');
          return { revision: 8n };
        }),
      },
      appSetting: {
        upsert: jest.fn(async () => {
          operations.push('app-setting-upsert');
          return {};
        }),
      },
    };
    const definition = applicationSettings.find(
      (candidate) => candidate.key === settingKeys.privateAuthAdReadEnabled,
    );
    if (definition === undefined) throw new Error('directory setting definition missing');

    await upsertInstallSetting(
      transaction as unknown as InstallSettingsWriteTransaction,
      definition,
      true,
    );

    expect(operations).toEqual([
      'settings-lock',
      'read-revision',
      'app-setting-upsert',
      'bump-revision',
    ]);
  });
});
