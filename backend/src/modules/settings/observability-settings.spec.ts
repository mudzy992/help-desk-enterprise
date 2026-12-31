import { Test } from '@nestjs/testing';
import { PrismaService } from '../../common/prisma/prisma.service';
import { applicationSettings } from './definitions/application-settings';
import {
  defaultObservabilityRequestLogRetentionDays,
  defaultSupportBundleRecentLogsMinutes,
} from './definitions/observability-settings';
import { validateSettingValue } from './settings-value';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { settingKeys } from './setting-keys';
import { SETTINGS_REGISTRY } from './settings.registry-token';
import { SettingsService } from './settings.service';

jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

describe('observability settings', () => {
  it('defaults support bundle flags and uses the canonical privacy audit-retention setting', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        SettingsService,
        {
          provide: SETTINGS_REGISTRY,
          useValue: createSettingsRegistry(applicationSettings),
        },
        {
          provide: PrismaService,
          useValue: { appSetting: { findUnique: jest.fn().mockResolvedValue(null) } },
        },
      ],
    }).compile();
    const service = moduleRef.get(SettingsService);
    expect(
      await service.getSetting(settingKeys.privatePrivacyRetentionAuditDays),
    ).toBe(0);
    expect(
      await service.getSetting(
        settingKeys.privateObservabilityRequestLogRetentionDays,
      ),
    ).toBe(defaultObservabilityRequestLogRetentionDays);
    expect(
      await service.getSetting(settingKeys.privateObservabilitySupportBundleEnabled),
    ).toBe(true);
    expect(
      await service.getSetting(
        settingKeys.privateObservabilitySupportBundleIncludeConfigSnapshot,
      ),
    ).toBe(true);
    expect(
      await service.getSetting(
        settingKeys.privateObservabilitySupportBundleIncludeRecentLogs,
      ),
    ).toBe(true);
    expect(
      await service.getSetting(
        settingKeys.privateObservabilitySupportBundleIncludeAuditExport,
      ),
    ).toBe(true);
    expect(
      await service.getSetting(
        settingKeys.privateObservabilitySupportBundleRecentLogsMinutes,
      ),
    ).toBe(defaultSupportBundleRecentLogsMinutes);
  });

  it('retires the duplicate observability audit-retention setting', () => {
    expect(
      applicationSettings.some(
        (definition) =>
          definition.key === 'private.observability.auditRetentionDays',
      ),
    ).toBe(false);
    expect(
      applicationSettings.some(
        (definition) =>
          definition.key === settingKeys.privatePrivacyRetentionAuditDays,
      ),
    ).toBe(true);
  });

  it('bounds persisted request-log retention to 30 days', () => {
    const definition = applicationSettings.find(
      (setting) =>
        setting.key === settingKeys.privateObservabilityRequestLogRetentionDays,
    );
    expect(definition).toBeDefined();
    expect(validateSettingValue(definition!, 30)).toBe(30);
    expect(() => validateSettingValue(definition!, 31)).toThrow(
      'Value must be an integer between 1 and 30',
    );
  });

  it('bounds the support-bundle recent-log window to 24 hours', () => {
    const definition = applicationSettings.find(
      (setting) =>
        setting.key ===
        settingKeys.privateObservabilitySupportBundleRecentLogsMinutes,
    );
    expect(definition).toBeDefined();
    expect(validateSettingValue(definition!, 24 * 60)).toBe(24 * 60);
    expect(() => validateSettingValue(definition!, 24 * 60 + 1)).toThrow(
      'Value must be an integer between 1 and 1440',
    );
  });
});
