import { runWithRequestId } from '../../common/request-context/request-context.storage';
import { settingKeys } from './setting-keys';
import {
  maxCriticalSnapshots,
  readCriticalSettingValue,
  readCriticalSnapshotCount,
  rememberCriticalSettingValue,
  resetCriticalSnapshots,
} from './settings-critical-snapshot';
import { isSecurityCriticalSetting, securityCriticalSettingKeys } from './settings-critical-keys';
import {
  readSettingWithSnapshot,
  setSharedSettingsSnapshotTtlMs,
} from './settings-snapshot';

function prismaWith(findMany: jest.Mock): {
  readonly appSetting: { findMany: jest.Mock };
} {
  return { appSetting: { findMany } };
}

describe('critical settings (W3.25/W3.26, BA-settings-02)', () => {
  beforeEach(() => {
    resetCriticalSnapshots();
    setSharedSettingsSnapshotTtlMs(5_000);
  });

  it('answers from the request listing, and forces that listing to be fresh', async () => {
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
    // One listing per request, not one query per key and not a second query for
    // the critical set (W3.26 removed that one: it was the smoke's extra query).
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({ select: { key: true, value: true } });
  });

  it('ignores a shared listing younger than the TTL, then publishes the fresh one', async () => {
    let stored: readonly { key: string; value: unknown }[] = [
      { key: settingKeys.privateAuthMode, value: 'local' },
      { key: settingKeys.publicBrandingAppName, value: 'Staro ime' },
    ];
    const findMany = jest.fn(async () => stored);
    const prisma = prismaWith(findMany);

    // Request 1 loads the listing and it is reused cross-request for 5 s...
    await runWithRequestId('req-1', () =>
      readSettingWithSnapshot({
        prisma,
        key: settingKeys.publicBrandingAppName,
        readOne: async () => undefined,
      }),
    );
    expect(findMany).toHaveBeenCalledTimes(1);

    // ...somebody changes the policy elsewhere, and request 2 reads a critical key.
    stored = [
      { key: settingKeys.privateAuthMode, value: 'entra' },
      { key: settingKeys.publicBrandingAppName, value: 'Novo ime' },
    ];
    const answer = await runWithRequestId('req-2', () =>
      readCriticalSettingValue(prisma, settingKeys.privateAuthMode),
    );
    expect(answer).toEqual({ listed: true, value: 'entra' });
    // Request 2 paid one query; the rest of request 2 reads the same map.
    expect(findMany).toHaveBeenCalledTimes(2);
    await expect(
      runWithRequestId('req-2', () =>
        readSettingWithSnapshot({
          prisma,
          key: settingKeys.publicBrandingAppName,
          readOne: async () => undefined,
        }),
      ),
    ).resolves.toBe('Novo ime');
    expect(findMany).toHaveBeenCalledTimes(2);

    // And the fresh listing was *published*, not just dropped: request 3 costs
    // nothing, because invalidating it would make every request pay a listing.
    await expect(
      runWithRequestId('req-3', () =>
        readSettingWithSnapshot({
          prisma,
          key: settingKeys.publicBrandingAppName,
          readOne: async () => undefined,
        }),
      ),
    ).resolves.toBe('Novo ime');
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it('sees a value written earlier in the same request', async () => {
    const findMany = jest.fn(async () => [
      { key: settingKeys.privateInstallCompletedAt, value: null },
    ]);
    const prisma = prismaWith(findMany);
    const answer = await runWithRequestId('req-3', async () => {
      await readCriticalSettingValue(prisma, settingKeys.privateInstallCompletedAt);
      rememberCriticalSettingValue(settingKeys.privateInstallCompletedAt, '2026-12-05T10:00:00Z');
      return readCriticalSettingValue(prisma, settingKeys.privateInstallCompletedAt);
    });
    expect(answer).toEqual({ listed: true, value: '2026-12-05T10:00:00Z' });
  });

  it('gives no snapshot outside a request', async () => {
    const findMany = jest.fn();
    const answer = await readCriticalSettingValue(prismaWith(findMany), settingKeys.privateAuthMode);
    expect(answer).toEqual({ listed: false });
    expect(findMany).not.toHaveBeenCalled();
  });

  it('falls back to the caller when the table cannot be listed', async () => {
    const findMany = jest.fn(async () => {
      throw new Error('connection lost');
    });
    const answer = await runWithRequestId('req-4', () =>
      readCriticalSettingValue(prismaWith(findMany), settingKeys.privateAuthMode),
    );
    expect(answer).toEqual({ listed: false });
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
        settingKeys.privateSecurityCaptchaProvider,
      ]),
    );
    // The install latch is read by a global guard on every request and can only
    // be stale in the fail-closed direction, so freshness there would cost the
    // whole application a query per request for nothing (see the W3.26 note).
    expect(isSecurityCriticalSetting(settingKeys.privateInstallCompletedAt)).toBe(false);
    expect(isSecurityCriticalSetting(settingKeys.privateReadOnlyModeEnabled)).toBe(true);
    // Branding, prefixes and templates are not enforcement.
    expect(isSecurityCriticalSetting(settingKeys.publicBrandingAppName)).toBe(false);
    expect(isSecurityCriticalSetting(settingKeys.privateProblemsNumberPrefix)).toBe(false);
  });
});
