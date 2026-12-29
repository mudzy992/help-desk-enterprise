import JSZip from 'jszip';
import { Readable } from 'node:stream';
import { SupportBundleService } from './support-bundle.service';
import { recordSupportBundleAudit } from './record-support-bundle-audit';
import { supportBundleConfigSnapshotFileName } from './observability.constants';
import { applicationSettings } from '../settings/definitions/application-settings';
import { settingKeys } from '../settings/setting-keys';
import type {
  SettingDefinition,
  SettingsRegistry,
} from '../settings/settings.types';
import { createSettingsRegistry } from '../settings/registry/create-settings-registry';

jest.mock('./record-support-bundle-audit', () => ({
  recordSupportBundleAudit: jest.fn().mockResolvedValue(undefined),
}));

const syntheticServiceCount = 6_000;
const testSettingsRegistry = createSettingsRegistry(applicationSettings);
const protectedSettingKey = settingKeys.privateObservabilitySupportBundleEnabled;
const protectedSettingDefinition = testSettingsRegistry.requireDefinition(
  protectedSettingKey,
);
const registryWithSecretAllowlistedSetting = {
  ...testSettingsRegistry,
  getDefinition: (key: string) =>
    key === protectedSettingKey
      ? ({
          ...protectedSettingDefinition,
          visibility: 'secret',
        } as SettingDefinition)
      : testSettingsRegistry.getDefinition(key),
} as SettingsRegistry;

describe('support bundle bounded-memory generation', () => {
  it('summarizes a large catalog with counts and never reads or exports business rows', async () => {
    const countDelegate = (count: number) => ({
      count: jest.fn().mockResolvedValue(count),
      findMany: jest.fn(() => {
        throw new Error('Config snapshot must not read catalog rows');
      }),
    });
    const serviceDelegate = countDelegate(syntheticServiceCount);
    const emptyDelegate = countDelegate(0);
    const transaction = {
      routingRule: emptyDelegate,
      businessHoursCalendar: emptyDelegate,
      slaProfile: emptyDelegate,
      slaRule: emptyDelegate,
      slaEscalationRule: emptyDelegate,
      priorityMatrixRule: emptyDelegate,
      service: serviceDelegate,
      formVersion: emptyDelegate,
      organizationalUnit: emptyDelegate,
      group: emptyDelegate,
      responseTemplate: emptyDelegate,
      playbook: emptyDelegate,
    };
    const prisma = {
      $transaction: jest.fn(
        async (
          work: (client: typeof transaction) => Promise<unknown>,
          options: { readonly isolationLevel?: string },
        ) => {
          expect(options.isolationLevel).toBe('RepeatableRead');
          return work(transaction);
        },
      ),
    };
    const getSetting = jest.fn().mockResolvedValue(undefined);
    const service = new SupportBundleService(
      prisma as never,
      {
        getPublicSettings: jest.fn().mockResolvedValue({}),
        getPrivateSettings: jest.fn().mockResolvedValue({}),
        getSetting,
      } as never,
      emptyAuditLogService() as never,
      {
        load: jest.fn().mockResolvedValue({
          auditRetentionDays: 90,
          requestLogRetentionDays: 14,
          supportBundleEnabled: true,
          includeConfigSnapshot: true,
          includeRecentLogs: false,
          includeAuditExport: false,
          recentLogsMinutes: 60,
        }),
      } as never,
      { setRetentionDays: jest.fn() } as never,
      {
        acquire: jest.fn().mockResolvedValue({
          signal: new AbortController().signal,
          release: jest.fn().mockResolvedValue(undefined),
        }),
        consumeRateLimit: jest.fn().mockResolvedValue(undefined),
      } as never,
      {} as never,
      {} as never,
      registryWithSecretAllowlistedSetting,
    );

    const archive = await service.createArchive({
      actorUserId: 'synthetic-super-admin',
      requestId: 'synthetic-request',
      scope: ['configuration'],
      auditSelection: null,
    });
    try {
      expect(archive).not.toHaveProperty('buffer');
      expect(archive.stream).toBeDefined();
      const chunks: Buffer[] = [];
      for await (const chunk of archive.stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const zip = await JSZip.loadAsync(Buffer.concat(chunks));
      const serialized = await zip
        .file(supportBundleConfigSnapshotFileName)!
        .async('string');
      const snapshot = JSON.parse(serialized) as {
        readonly settings: Readonly<Record<string, unknown>>;
        readonly inventory: Readonly<Record<string, number>>;
      };

      expect(snapshot.inventory.services).toBe(syntheticServiceCount);
      expect(serialized).not.toContain('Synthetic service');
      expect(serialized).not.toContain('synthetic-service');
      expect(snapshot.settings).not.toHaveProperty(protectedSettingKey);
      expect(getSetting).not.toHaveBeenCalledWith(protectedSettingKey);
      expect(serviceDelegate.count).toHaveBeenCalledTimes(1);
      expect(serviceDelegate.findMany).not.toHaveBeenCalled();
      expect(recordSupportBundleAudit).toHaveBeenCalledTimes(1);
    } finally {
      await archive.cleanup();
    }
  }, 30_000);
});

function emptyAuditLogService() {
  return {
    streamSnapshotExportJson: jest.fn().mockReturnValue(Readable.from([])),
  };
}
