import type { Prisma } from '../../generated/prisma/client';
import { settingKeys } from '../settings/setting-keys';
import type { SettingValue } from '../settings/settings.types';
import {
  selectSupportBundleConfigSettings,
  supportBundleConfigSettingAllowlist,
} from './support-bundle-content-allowlist';
import { createSupportBundleConfigSnapshotStream } from './stream-support-bundle-config-snapshot';

const emptyDelegate = { findMany: jest.fn().mockResolvedValue([]) };
const emptySnapshotClient = {
  routingRule: emptyDelegate,
  businessHoursCalendar: emptyDelegate,
  slaProfile: emptyDelegate,
  slaRule: emptyDelegate,
  slaEscalationRule: emptyDelegate,
  priorityMatrixRule: emptyDelegate,
  service: emptyDelegate,
  formVersion: emptyDelegate,
  organizationalUnit: emptyDelegate,
  group: emptyDelegate,
  responseTemplate: emptyDelegate,
  playbook: emptyDelegate,
};

describe('support-bundle configuration allowlist (W9.18)', () => {
  it('selects only the seven private observability policy keys', () => {
    const source: Record<string, SettingValue> = {
      [settingKeys.privateObservabilityAuditRetentionDays]: 120,
      [settingKeys.privateObservabilityRequestLogRetentionDays]: 30,
      [settingKeys.privateObservabilitySupportBundleEnabled]: true,
      [settingKeys.privateObservabilitySupportBundleIncludeConfigSnapshot]: true,
      [settingKeys.privateObservabilitySupportBundleIncludeRecentLogs]: false,
      [settingKeys.privateObservabilitySupportBundleIncludeAuditExport]: true,
      [settingKeys.privateObservabilitySupportBundleRecentLogsMinutes]: 60,
      privateAuthenticationSigningSecret: 'must-not-export',
      outboundMailPassword: 'must-not-export',
      brandingLogoData: 'must-not-export',
    };

    const selected = selectSupportBundleConfigSettings(source);
    expect(Object.keys(selected).sort()).toEqual(
      [...supportBundleConfigSettingAllowlist].sort(),
    );
    expect(selected).not.toHaveProperty('privateAuthenticationSigningSecret');
    expect(selected).not.toHaveProperty('outboundMailPassword');
    expect(selected).not.toHaveProperty('brandingLogoData');
  });

  it('re-applies the allowlist at the JSON serialization boundary', async () => {
    const secretKey = 'privateAuthenticationSigningSecret';
    const stream = createSupportBundleConfigSnapshotStream({
      prisma: emptySnapshotClient as unknown as Prisma.TransactionClient,
      settings: {
        [settingKeys.privateObservabilitySupportBundleEnabled]: true,
        [secretKey]: 'never-serialize-this-value',
        privateMailPassword: 'also-never-serialize',
      } as Record<string, SettingValue>,
      capturedAt: new Date('2026-10-29T00:00:00.000Z'),
    });
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const serialized = Buffer.concat(chunks).toString('utf8');
    const snapshot = JSON.parse(serialized) as {
      readonly settings: Readonly<Record<string, unknown>>;
    };

    expect(Object.keys(snapshot.settings)).toEqual([
      settingKeys.privateObservabilitySupportBundleEnabled,
    ]);
    expect(serialized).not.toContain(secretKey);
    expect(serialized).not.toContain('never-serialize-this-value');
    expect(serialized).not.toContain('also-never-serialize');
  });
});
