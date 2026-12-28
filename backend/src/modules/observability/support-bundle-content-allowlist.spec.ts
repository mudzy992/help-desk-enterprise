import type { Prisma } from '../../generated/prisma/client';
import { applicationSettings } from '../settings/definitions/application-settings';
import { settingKeys } from '../settings/setting-keys';
import { createSettingsRegistry } from '../settings/registry/create-settings-registry';
import type {
  SettingDefinition,
  SettingValue,
  SettingsRegistry,
} from '../settings/settings.types';
import {
  createSupportBundleConfigSnapshot,
  selectSupportBundleConfigSettings,
  supportBundleConfigInventoryFieldAllowlist,
  supportBundleConfigRedactedCategories,
  supportBundleConfigSettingAllowlist,
  supportBundleConfigSnapshotTopLevelFieldAllowlist,
} from './support-bundle-content-allowlist';
import { createSupportBundleConfigSnapshotStream } from './stream-support-bundle-config-snapshot';
import { createSupportBundleManifest } from './create-support-bundle-manifest';
import type { SupportBundleConfiguration } from './observability.types';

const registry = createSettingsRegistry(applicationSettings);

function emptyCountDelegate(count = 0) {
  return {
    count: jest.fn().mockResolvedValue(count),
    findMany: jest.fn(() => {
      throw new Error('Support-bundle config must not read business rows');
    }),
  };
}

const emptySnapshotClient = {
  routingRule: emptyCountDelegate(1),
  businessHoursCalendar: emptyCountDelegate(2),
  slaProfile: emptyCountDelegate(3),
  slaRule: emptyCountDelegate(4),
  slaEscalationRule: emptyCountDelegate(5),
  priorityMatrixRule: emptyCountDelegate(6),
  service: emptyCountDelegate(7),
  formVersion: emptyCountDelegate(8),
  organizationalUnit: emptyCountDelegate(9),
  group: emptyCountDelegate(10),
  responseTemplate: emptyCountDelegate(11),
  playbook: emptyCountDelegate(12),
};

describe('support-bundle configuration default-deny allowlist (W9.19)', () => {
  it('selects only the seven non-secret, non-string observability policy settings', () => {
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
      customerPortalBaseUrl: 'https://business.example.invalid',
    };

    const selected = selectSupportBundleConfigSettings(source, registry);
    expect(Object.keys(selected).sort()).toEqual(
      [...supportBundleConfigSettingAllowlist].sort(),
    );
    expect(selected).not.toHaveProperty('privateAuthenticationSigningSecret');
    expect(selected).not.toHaveProperty('outboundMailPassword');
    expect(selected).not.toHaveProperty('brandingLogoData');
    expect(selected).not.toHaveProperty('customerPortalBaseUrl');
  });

  it('fails closed when the registry marks an otherwise allowlisted key as secret', () => {
    const targetKey = settingKeys.privateObservabilitySupportBundleEnabled;
    const definition = registry.requireDefinition(targetKey);
    const secretDefinition = {
      ...definition,
      visibility: 'secret',
    } as SettingDefinition;
    const secretRegistry = {
      ...registry,
      getDefinition: (key: string) =>
        key === targetKey ? secretDefinition : registry.getDefinition(key),
    } as SettingsRegistry;

    expect(
      selectSupportBundleConfigSettings(
        { [targetKey]: true },
        secretRegistry,
      ),
    ).not.toHaveProperty(targetKey);
  });

  it('fails closed when registry visibility or value type is missing or unsupported', () => {
    const targetKey = settingKeys.privateObservabilitySupportBundleEnabled;
    const originalDefinition = registry.requireDefinition(targetKey);
    const missingRegistry = {
      ...registry,
      getDefinition: (key: string) =>
        key === targetKey ? undefined : registry.getDefinition(key),
    } as SettingsRegistry;
    const unknownVisibilityRegistry = {
      ...registry,
      getDefinition: (key: string) =>
        key === targetKey
          ? ({ ...originalDefinition, visibility: 'unclassified' } as unknown as SettingDefinition)
          : registry.getDefinition(key),
    } as SettingsRegistry;
    const unsupportedTypeRegistry = {
      ...registry,
      getDefinition: (key: string) =>
        key === targetKey
          ? ({ ...originalDefinition, valueType: 'string' } as SettingDefinition)
          : registry.getDefinition(key),
    } as SettingsRegistry;

    for (const candidateRegistry of [
      missingRegistry,
      unknownVisibilityRegistry,
      unsupportedTypeRegistry,
    ]) {
      expect(
        selectSupportBundleConfigSettings(
          { [targetKey]: true },
          candidateRegistry,
        ),
      ).not.toHaveProperty(targetKey);
    }
  });

  it('rejects runtime values that do not match an allowlisted registry type', () => {
    const booleanKey = settingKeys.privateObservabilitySupportBundleEnabled;
    const numericKey = settingKeys.privateObservabilityAuditRetentionDays;
    const nonFiniteKey = settingKeys.privateObservabilitySupportBundleRecentLogsMinutes;
    const selected = selectSupportBundleConfigSettings(
      {
        [booleanKey]: 'true',
        [numericKey]: '90',
        [nonFiniteKey]: Number.POSITIVE_INFINITY,
      },
      registry,
    );

    expect(selected).not.toHaveProperty(booleanKey);
    expect(selected).not.toHaveProperty(numericKey);
    expect(selected).not.toHaveProperty(nonFiniteKey);
  });

  it('never serializes any registry-secret key/value at the config boundary', async () => {
    const source = Object.fromEntries(
      applicationSettings.map((definition) => [
        definition.key,
        settingValueSentinel(definition),
      ]),
    ) as Record<string, SettingValue>;
    const secretDefinitions = applicationSettings.filter(
      ({ visibility }) => visibility === 'secret',
    );
    const stream = createSupportBundleConfigSnapshotStream({
      prisma: emptySnapshotClient as unknown as Prisma.TransactionClient,
      settings: source,
      registry,
      capturedAt: new Date('2026-10-29T00:00:00.000Z'),
    });
    const serialized = await readStream(stream);
    const snapshot = JSON.parse(serialized) as {
      readonly settings: Readonly<Record<string, unknown>>;
    };

    expect(Object.keys(snapshot.settings).sort()).toEqual(
      [...supportBundleConfigSettingAllowlist].sort(),
    );
    for (const definition of secretDefinitions) {
      expect(snapshot.settings).not.toHaveProperty(definition.key);
      expect(serialized).not.toContain(definition.key);
      if (typeof source[definition.key] !== 'boolean') {
        expect(serialized).not.toContain(String(source[definition.key]));
      }
    }
    expect(serialized).not.toContain('business.example.invalid');
  });

  it('emits a count-only schema with exact root and inventory field allowlists', async () => {
    const stream = createSupportBundleConfigSnapshotStream({
      prisma: emptySnapshotClient as unknown as Prisma.TransactionClient,
      settings: {
        [settingKeys.privateObservabilitySupportBundleEnabled]: true,
        unexpectedSetting: 'business-value',
      },
      registry,
      capturedAt: new Date('2026-10-29T00:00:00.000Z'),
    });
    const serialized = await readStream(stream);
    const snapshot = JSON.parse(serialized) as {
      readonly schemaVersion: number;
      readonly settings: Readonly<Record<string, unknown>>;
      readonly inventory: Readonly<Record<string, unknown>>;
    };

    expect(Object.keys(snapshot).sort()).toEqual(
      [...supportBundleConfigSnapshotTopLevelFieldAllowlist].sort(),
    );
    expect(Object.keys(snapshot.inventory)).toEqual(
      [...supportBundleConfigInventoryFieldAllowlist],
    );
    expect(snapshot.schemaVersion).toBe(2);
    expect(snapshot.inventory).toEqual({
      routingRules: 1,
      businessHoursCalendars: 2,
      slaProfiles: 3,
      slaRules: 4,
      slaEscalationRules: 5,
      priorityMatrixRules: 6,
      services: 7,
      formVersions: 8,
      organizationalUnits: 9,
      groups: 10,
      responseTemplates: 11,
      playbooks: 12,
    });
    expect(snapshot.settings).not.toHaveProperty('unexpectedSetting');
    expect(serialized).not.toContain('business-value');
    for (const delegate of Object.values(emptySnapshotClient)) {
      expect(delegate.findMany).not.toHaveBeenCalled();
    }
  });

  it('projects unknown business fields out and rejects malformed inventory counts', () => {
    const projected = createSupportBundleConfigSnapshot({
      capturedAt: new Date('2026-10-29T00:00:00.000Z'),
      settings: {
        [settingKeys.privateObservabilitySupportBundleEnabled]: true,
        privateAuthenticationSigningSecret: 'secret-value',
      },
      registry,
      inventory: {
        ...Object.fromEntries(
          supportBundleConfigInventoryFieldAllowlist.map((field) => [field, 0]),
        ),
        serviceName: 'customer-sensitive-name',
        formSchema: { title: 'confidential workflow' },
      },
    });

    expect(JSON.stringify(projected)).not.toContain('customer-sensitive-name');
    expect(JSON.stringify(projected)).not.toContain('confidential workflow');
    expect(JSON.stringify(projected)).not.toContain('secret-value');
    expect(Object.keys(projected)).toEqual([
      ...supportBundleConfigSnapshotTopLevelFieldAllowlist,
    ]);
    expect(Object.keys(projected.inventory)).toEqual(
      [...supportBundleConfigInventoryFieldAllowlist],
    );
    for (const invalidCount of [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      '6000',
    ]) {
      expect(() =>
        createSupportBundleConfigSnapshot({
          capturedAt: new Date('2026-10-29T00:00:00.000Z'),
          settings: {},
          registry,
          inventory: {
            ...Object.fromEntries(
              supportBundleConfigInventoryFieldAllowlist.map((field) => [field, 0]),
            ),
            services: invalidCount,
          },
        }),
      ).toThrow('Invalid support-bundle inventory count for services');
    }
  });

  it('discloses the settings allowlist and omitted data categories in the manifest', () => {
    const manifest = createSupportBundleManifest({
      generatedAt: new Date('2026-10-29T00:00:00.000Z'),
      requestId: 'request-1',
      actorUserId: 'admin-1',
      configuration: configuration(),
      parts: ['manifest.json', 'config-snapshot.json'],
    });

    expect(manifest.redactions.configSnapshot).toEqual({
      includedSettingKeys: [...supportBundleConfigSettingAllowlist],
      omittedCategories: [...supportBundleConfigRedactedCategories],
    });

    const manifestWithoutSnapshot = createSupportBundleManifest({
      generatedAt: new Date('2026-10-29T00:00:00.000Z'),
      requestId: 'request-2',
      actorUserId: 'admin-1',
      configuration: { ...configuration(), includeConfigSnapshot: false },
      parts: ['manifest.json'],
    });
    expect(manifestWithoutSnapshot.redactions.configSnapshot).toBeNull();
  });
});

function settingValueSentinel(definition: SettingDefinition): SettingValue {
  if (definition.valueType === 'number') return 37;
  if (definition.valueType === 'boolean') return true;
  return `registry-secret-sentinel:${definition.key}`;
}

function configuration(): SupportBundleConfiguration {
  return {
    auditRetentionDays: 90,
    requestLogRetentionDays: 14,
    supportBundleEnabled: true,
    includeConfigSnapshot: true,
    includeRecentLogs: false,
    includeAuditExport: false,
    recentLogsMinutes: 60,
  };
}

async function readStream(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}
