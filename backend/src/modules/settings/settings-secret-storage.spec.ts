import { randomBytes } from 'node:crypto';
import { applicationSettings } from './definitions/application-settings';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { listSettingsRegistry } from './list-settings-registry';
import { createInMemorySettingsPrisma } from './create-in-memory-settings-prisma';
import { settingKeys } from './setting-keys';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { SettingsService } from './settings.service';
import {
  decryptSettingSecret,
  isEncryptedSettingSecret,
  readSettingsSecretDecryptionKeys,
} from './settings-secret-cipher';
import { needsSecretRekey, readStoredSettingValue, toStoredSettingValue } from './settings-secret-storage';
import {
  readSettingsSecretMetrics,
  resetSettingsSecretMetricsForTests,
} from './settings-secret-metrics';

const env = {
  NODE_ENV: 'test',
  SETTINGS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
} as NodeJS.ProcessEnv;

const registry = createSettingsRegistry(applicationSettings);
const secretDefinition = registry.requireDefinition(settingKeys.privateSmtpPassword);
const plainDefinition = registry.requireDefinition(settingKeys.privateAuthMode);

describe('settings secret storage boundary (W3.24, BA-settings-01)', () => {
  beforeEach(() => resetSettingsSecretMetricsForTests());

  it('encrypts a secret on write and opens it on read', () => {
    const stored = toStoredSettingValue(secretDefinition, 'smtp-password', env);
    expect(isEncryptedSettingSecret(stored)).toBe(true);
    expect(String(stored)).not.toContain('smtp-password');
    expect(readStoredSettingValue(secretDefinition, stored, env)).toBe('smtp-password');
  });

  it('leaves non-secret values exactly as they were', () => {
    expect(toStoredSettingValue(plainDefinition, 'local', env)).toBe('local');
    expect(readStoredSettingValue(plainDefinition, 'local', env)).toBe('local');
  });

  it('keeps an empty secret empty instead of producing an envelope', () => {
    expect(toStoredSettingValue(secretDefinition, '', env)).toBe('');
  });

  it('reads a legacy plaintext row unchanged, and flags it for re-encryption', () => {
    expect(readStoredSettingValue(secretDefinition, 'legacy-plain', env)).toBe('legacy-plain');
    expect(needsSecretRekey(secretDefinition, 'legacy-plain', env)).toBe(true);
    const fresh = toStoredSettingValue(secretDefinition, 'fresh', env);
    expect(needsSecretRekey(secretDefinition, fresh, env)).toBe(false);
    expect(needsSecretRekey(plainDefinition, 'anything', env)).toBe(false);
  });

  it('flags an envelope from another key, and still opens it from the rotation list', () => {
    const otherEnv = { NODE_ENV: 'test', SETTINGS_ENCRYPTION_KEY: randomBytes(32).toString('base64') } as NodeJS.ProcessEnv;
    const foreign = toStoredSettingValue(secretDefinition, 'foreign', otherEnv) as string;
    expect(needsSecretRekey(secretDefinition, foreign, env)).toBe(true);
    expect(() => readStoredSettingValue(secretDefinition, foreign, env)).toThrow();
    expect(
      readStoredSettingValue(secretDefinition, foreign, {
        ...env,
        SETTINGS_ENCRYPTION_KEY_PREVIOUS: otherEnv.SETTINGS_ENCRYPTION_KEY,
      } as NodeJS.ProcessEnv),
    ).toBe('foreign');
  });

  it('service: the row is ciphertext, the loader gets plaintext, the screen gets a placeholder', async () => {
    const memory = createInMemorySettingsPrisma();
    const service = new SettingsService(registry, memory.prisma as unknown as PrismaService);
    await service.setSettingValue(settingKeys.privateSmtpPassword, 'hunter2-smtp', {
      reason: 'W3.24 proof',
      actorUserId: 'admin-1',
    });

    const row = memory.getStored(settingKeys.privateSmtpPassword) as {
      value: unknown;
      isSecret: boolean;
    };
    expect(row.isSecret).toBe(true);
    expect(isEncryptedSettingSecret(row.value)).toBe(true);
    expect(JSON.stringify(row)).not.toContain('hunter2-smtp');
    expect(
      decryptSettingSecret(row.value as string, readSettingsSecretDecryptionKeys()),
    ).toBe('hunter2-smtp');

    expect(await service.getSecretForInternalUse(settingKeys.privateSmtpPassword)).toBe(
      'hunter2-smtp',
    );
    await expect(service.getSetting(settingKeys.privateSmtpPassword)).rejects.toThrow(
      /getSecretForInternalUse/,
    );
    const listed = await listSettingsRegistry(
      memory.prisma as unknown as PrismaService,
      registry,
    );
    const entry = listed.find((row) => row.key === settingKeys.privateSmtpPassword);
    expect(entry).toMatchObject({ value: '[REDACTED]', isSet: true });
    expect(JSON.stringify(listed)).not.toContain('hunter2-smtp');
  });

  it('fails the write instead of falling back to plaintext when no key exists', () => {
    expect(() =>
      toStoredSettingValue(secretDefinition, 'must-not-leak', {
        NODE_ENV: 'production',
      } as NodeJS.ProcessEnv),
    ).toThrow(/SETTINGS_ENCRYPTION_KEY/);
  });

  it('counts decrypts and failures, so a key mismatch is visible and alertable', () => {
    const stored = toStoredSettingValue(secretDefinition, 'counted', env);
    expect(readStoredSettingValue(secretDefinition, stored, env)).toBe('counted');
    expect(readSettingsSecretMetrics()).toEqual({ decrypts: 1, failures: 0 });

    const foreign = toStoredSettingValue(secretDefinition, 'foreign', {
      NODE_ENV: 'test',
      SETTINGS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    } as NodeJS.ProcessEnv);
    expect(() => readStoredSettingValue(secretDefinition, foreign, env)).toThrow();
    expect(readSettingsSecretMetrics()).toEqual({ decrypts: 1, failures: 1 });
  });
});
