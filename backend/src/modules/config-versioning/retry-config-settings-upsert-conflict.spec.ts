import {
  ConfigSettingsUpsertConflictError,
  isAppSettingKeyUniqueViolation,
} from './config-settings-upsert-conflict';
import { retryConfigSettingsUpsertConflictOnce } from './retry-config-settings-upsert-conflict';

function createConflict(): ConfigSettingsUpsertConflictError {
  return new ConfigSettingsUpsertConflictError(
    'public.branding.appName',
    true,
    7n,
    Object.assign(new Error('duplicate key'), {
      code: 'P2002',
      meta: { target: ['key'] },
    }),
  );
}

describe('AppSetting key conflict handling', () => {
  it('recognizes only a P2002/23505 on AppSetting.key', () => {
    expect(isAppSettingKeyUniqueViolation({
      code: 'P2002',
      meta: { target: 'AppSetting_key_key' },
    })).toBe(true);
    expect(isAppSettingKeyUniqueViolation({
      code: 'P2002',
      meta: { target: ['key'] },
    })).toBe(true);
    expect(isAppSettingKeyUniqueViolation({
      code: '23505',
      message: 'duplicate key violates AppSetting_key_key',
    })).toBe(true);
    expect(isAppSettingKeyUniqueViolation({
      code: 'P2002',
      meta: { target: ['email'] },
    })).toBe(false);
    expect(isAppSettingKeyUniqueViolation({
      code: 'P2003',
      meta: { target: ['key'] },
    })).toBe(false);
  });

  it('retries the full operation once after the first transaction rejects', async () => {
    const conflict = createConflict();
    const operation = jest
      .fn<Promise<string>, []>()
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce('activated');

    await expect(retryConfigSettingsUpsertConflictOnce(operation)).resolves.toBe('activated');
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it('does not retry unrelated failures and stops after a second collision', async () => {
    const unrelated = new Error('database unavailable');
    const noRetry = jest.fn<Promise<void>, []>().mockRejectedValue(unrelated);
    await expect(retryConfigSettingsUpsertConflictOnce(noRetry)).rejects.toBe(unrelated);
    expect(noRetry).toHaveBeenCalledTimes(1);

    const conflict = createConflict();
    const persistent = jest
      .fn<Promise<void>, []>()
      .mockRejectedValue(conflict);
    await expect(retryConfigSettingsUpsertConflictOnce(persistent)).rejects.toBe(conflict);
    expect(persistent).toHaveBeenCalledTimes(2);
  });
});
