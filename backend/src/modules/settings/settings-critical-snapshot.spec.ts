import { runWithRequestId } from '../../common/request-context/request-context.storage';
import { settingKeys } from './setting-keys';
import {
  maxCriticalSnapshots,
  readCriticalSettingValue,
  readCriticalSnapshotCount,
  rememberCriticalSettingValue,
  resetCriticalSnapshots,
} from './settings-critical-snapshot';
import { securityCriticalSettingKeys, isSecurityCriticalSetting } from './settings-critical-keys';

function prismaWith(findMany: jest.Mock): {
  readonly appSetting: { findMany: jest.Mock };
} {
  return { appSetting: { findMany } };
}

describe('critical settings snapshot (W3.25, BA-settings-02)', () => {
  beforeEach(() => resetCriticalSnapshots());

  it('reads the whole critical set with one query per request', async () => {
    const findMany = jest.fn(async () => [
      { key: settingKeys.privateReadOnlyModeEnabled, value: true },
      { key: settingKeys.privateAuthMode, value: 'entra' },
    ]);
    const prisma = prismaWith(findMany);

    const values = await runWithRequestId('req-1', async () => [
      await readCriticalSettingValue(prisma, settingKeys.privateReadOnlyModeEnabled),
      await readCriticalSettingValue(prisma, settingKeys.privateAuthMode),
      await readCriticalSettingValue(prisma, settingKeys.privateReadOnlyModeBypassRolesCsv),
    ]);

    expect(values[0]).toEqual({ listed: true, value: true });
    expect(values[1]).toEqual({ listed: true, value: 'entra' });
    // Absent from the table is "not set", not "unknown".
    expect(values[2]).toEqual({ listed: true, value: undefined });
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: { key: { in: securityCriticalSettingKeys } },
      select: { key: true, value: true },
    });
  });

  it('does not serve a value written after the request started', async () => {
    const findMany = jest.fn(async () => [
      { key: settingKeys.privateInstallCompletedAt, value: null },
    ]);
    const prisma = prismaWith(findMany);
    const answer = await runWithRequestId('req-2', async () => {
      await readCriticalSettingValue(prisma, settingKeys.privateInstallCompletedAt);
      rememberCriticalSettingValue(settingKeys.privateInstallCompletedAt, '2026-12-05T10:00:00Z');
      return readCriticalSettingValue(prisma, settingKeys.privateInstallCompletedAt);
    });
    expect(answer).toEqual({ listed: true, value: '2026-12-05T10:00:00Z' });
  });

  it('gives no snapshot outside a request', async () => {
    const findMany = jest.fn();
    const answer = await readCriticalSettingValue(
      prismaWith(findMany),
      settingKeys.privateAuthMode,
    );
    expect(answer).toEqual({ listed: false });
    expect(findMany).not.toHaveBeenCalled();
  });

  it('falls back to the caller when the table cannot be listed', async () => {
    const findMany = jest.fn(async () => {
      throw new Error('connection lost');
    });
    const answer = await runWithRequestId('req-3', () =>
      readCriticalSettingValue(prismaWith(findMany), settingKeys.privateAuthMode),
    );
    expect(answer).toEqual({ listed: false });
    expect(readCriticalSnapshotCount()).toBe(0);
  });

  it('keeps the per-request map bounded', async () => {
    const findMany = jest.fn(async () => []);
    for (let index = 0; index <= maxCriticalSnapshots; index += 1) {
      await runWithRequestId(`req-${index}`, () =>
        readCriticalSettingValue(prismaWith(findMany), settingKeys.privateAuthMode),
      );
    }
    expect(readCriticalSnapshotCount()).toBe(maxCriticalSnapshots);
  });

  it('names the enforcement-critical keys in exactly one list', () => {
    expect(securityCriticalSettingKeys).toEqual(
      expect.arrayContaining([
        settingKeys.privateReadOnlyModeEnabled,
        settingKeys.privateAuthMode,
        settingKeys.privateInstallCompletedAt,
      ]),
    );
    expect(isSecurityCriticalSetting(settingKeys.privateReadOnlyModeEnabled)).toBe(true);
    // Branding, prefixes and templates are not enforcement.
    expect(isSecurityCriticalSetting(settingKeys.publicBrandingAppName)).toBe(false);
    expect(isSecurityCriticalSetting(settingKeys.privateProblemsNumberPrefix)).toBe(false);
  });
});
