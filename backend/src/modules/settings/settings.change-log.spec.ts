import { Test } from '@nestjs/testing';
import { PrismaService } from '../../common/prisma/prisma.service';
import { changeLogEntityTypes } from '../change-log/change-log.constants';
import { parsePersistedChangeLogDiff } from '../change-log/parse-persisted-change-log-diff';
import { createInMemorySettingsPrisma } from './create-in-memory-settings-prisma';
import { applicationSettings } from './definitions/application-settings';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { settingKeys } from './setting-keys';
import { redactedSecretPlaceholder } from './settings.redaction';
import { SETTINGS_REGISTRY } from './settings.registry-token';
import { SettingsError, settingsErrorCodes } from './settings.error';
import { SettingsService } from './settings.service';
import {
  decryptSettingSecret,
  isEncryptedSettingSecret,
  readSettingsSecretDecryptionKeys,
} from './settings-secret-cipher';

jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

/**
 * W3.77 (`BA-clog-13`): the stored row names the change; the reader puts the
 * values back. Both halves are asserted, so a regression in either one fails here.
 */
function readStoredChanges(entry: { readonly diff: unknown }): unknown {
  return parsePersistedChangeLogDiff(entry.diff, { entityType: 'setting', entityId: 'setting' })
    .diff?.changes;
}

describe('SettingsService change log', () => {
  const createHarness = async () => {
    const memory = createInMemorySettingsPrisma();
    const moduleRef = await Test.createTestingModule({
      providers: [
        SettingsService,
        {
          provide: SETTINGS_REGISTRY,
          useValue: createSettingsRegistry(applicationSettings),
        },
        { provide: PrismaService, useValue: memory.prisma },
      ],
    }).compile();
    return { service: moduleRef.get(SettingsService), memory };
  };

  it('records a create without a previous state and an update with before/after', async () => {
    const { service, memory } = await createHarness();
    await service.setSettingValue(settingKeys.privateAuthMode, 'entra_ad', {
      reason: 'Switch authentication provider',
      actorUserId: 'admin-1',
    });
    expect(memory.changeLogs).toHaveLength(1);
    const created = memory.changeLogs[0];
    expect(created).toMatchObject({
      entityType: changeLogEntityTypes.setting,
      entityId: settingKeys.privateAuthMode,
      reason: 'Switch authentication provider',
      actorUserId: 'admin-1',
    });
    // W3.19 (`BA-clog-03`): the row did not exist, so the entry is a create with
    // no previous state — not an update whose before happens to be the default.
    expect(created.diff.action).toBe('create');
    expect(created.diff.before).toEqual({});
    expect(created.diff.after).toEqual({
      key: settingKeys.privateAuthMode,
      visibility: 'private',
      value: 'entra_ad',
    });

    /*
      W3.77 (`BA-clog-13`): the row stores where the value is, not a second copy of
      it; the reader resolves it back from the snapshots above.
    */
    expect(created.diff.changes).toEqual([
      { op: 'add', path: '/key' },
      { op: 'add', path: '/value' },
      { op: 'add', path: '/visibility' },
    ]);
    expect(readStoredChanges(created)).toEqual([
      { op: 'add', path: '/key', after: settingKeys.privateAuthMode },
      { op: 'add', path: '/value', after: 'entra_ad' },
      { op: 'add', path: '/visibility', after: 'private' },
    ]);

    await service.setSettingValue(settingKeys.privateAuthMode, 'local', {
      reason: 'Switch back to the local provider',
      actorUserId: 'admin-1',
    });
    const entry = memory.changeLogs[1];
    expect(entry.diff.action).toBe('update');
    expect(entry.diff.before).toEqual({
      key: settingKeys.privateAuthMode,
      visibility: 'private',
      value: 'entra_ad',
    });
    expect(entry.diff.after).toEqual({
      key: settingKeys.privateAuthMode,
      visibility: 'private',
      value: 'local',
    });
    expect(entry.diff.changes).toEqual([{ op: 'replace', path: '/value' }]);
    expect(readStoredChanges(entry)).toEqual([
      { op: 'replace', path: '/value', before: 'entra_ad', after: 'local' },
    ]);
    expect(JSON.stringify(entry.diff)).toBe(
      JSON.stringify(JSON.parse(JSON.stringify(entry.diff))),
    );
  });

  it('requires a reason and does not log failed mutations', async () => {
    const { service, memory } = await createHarness();
    await expect(
      service.setSettingValue(settingKeys.privateAuthMode, 'entra_ad', {
        reason: '   ',
        actorUserId: 'admin-1',
      }),
    ).rejects.toMatchObject({
      code: settingsErrorCodes.reasonRequired,
    });
    await expect(
      service.setSettingValue(settingKeys.privateAuthMode, 12 as never, {
        reason: 'Invalid type',
        actorUserId: 'admin-1',
      }),
    ).rejects.toBeInstanceOf(SettingsError);
    expect(memory.changeLogs).toEqual([]);
  });

  it('redacts secret values in the change log', async () => {
    const { service, memory } = await createHarness();
    await service.setSettingValue(
      settingKeys.privateAuthJwtSigningSecret,
      'plaintext-secret',
      { reason: 'Rotate JWT signing secret', actorUserId: 'admin-1' },
    );
    const entry = memory.changeLogs[0];
    expect(entry.diff.after).toEqual({
      key: settingKeys.privateAuthJwtSigningSecret,
      visibility: 'secret',
      value: redactedSecretPlaceholder,
    });
    expect(entry.diff.action).toBe('create');
    expect(entry.diff.before).toEqual({});
    expect(entry.diff.changes).toEqual([
      { op: 'add', path: '/key' },
      { op: 'add', path: '/value' },
      { op: 'add', path: '/visibility' },
    ]);
    expect(readStoredChanges(entry)).toEqual([
      { op: 'add', path: '/key', after: settingKeys.privateAuthJwtSigningSecret },
      { op: 'add', path: '/value', after: redactedSecretPlaceholder },
      { op: 'add', path: '/visibility', after: 'secret' },
    ]);
    expect(JSON.stringify(memory.changeLogs)).not.toContain('plaintext-secret');
    // W3.24: the change log is redacted *and* the row itself is ciphertext.
    expectSecretAtRest(memory.getStored(settingKeys.privateAuthJwtSigningSecret), 'plaintext-secret');
  });

  it('redacts extra asset reminder recipients from settings APIs and change logs', async () => {
    const { service, memory } = await createHarness();
    const raw = 'ops@example.com,asset-alerts@example.com';

    await service.setSettingValue(
      settingKeys.privateAssetsRemindersRecipients,
      raw,
      { reason: 'Set asset reminder recipients', actorUserId: 'admin-1' },
    );

    expectSecretAtRest(memory.getStored(settingKeys.privateAssetsRemindersRecipients), raw);
    expect(JSON.stringify(memory.changeLogs)).not.toContain(raw);
    expect(memory.changeLogs[0]?.diff.after).toEqual({
      key: settingKeys.privateAssetsRemindersRecipients,
      visibility: 'secret',
      value: redactedSecretPlaceholder,
    });
    const registry = await service.listRegistry();
    expect(registry.find((entry) => entry.key === settingKeys.privateAssetsRemindersRecipients)).toMatchObject({
      visibility: 'secret',
      value: redactedSecretPlaceholder,
      isSet: true,
    });
    await expect(service.getPrivateSettings()).resolves.not.toHaveProperty(
      settingKeys.privateAssetsRemindersRecipients,
    );
    await expect(service.getSetting(settingKeys.privateAssetsRemindersRecipients)).rejects.toThrow(
      'must be read via getSecretForInternalUse',
    );
    await expect(
      service.getSecretForInternalUse(settingKeys.privateAssetsRemindersRecipients),
    ).resolves.toBe(raw);
  });

  it('Paket 4.1: batch saves every key with one change-log entry each', async () => {
    const { service, memory } = await createHarness();
    await service.setSettingValues(
      [
        { key: settingKeys.publicBrandingAppName, value: 'Klijent Desk' },
        { key: settingKeys.publicBrandingTagline, value: 'Podrška' },
        { key: settingKeys.publicBrandingSupportEmail, value: 'podrska@example.com' },
      ],
      { reason: 'Brending', actorUserId: 'admin-1' },
    );
    expect(memory.changeLogs.map((entry) => entry.entityId)).toEqual([
      settingKeys.publicBrandingAppName,
      settingKeys.publicBrandingTagline,
      settingKeys.publicBrandingSupportEmail,
    ]);
    expect(await service.getSetting(settingKeys.publicBrandingTagline)).toBe('Podrška');
  });

  it('Paket 4.1: batch is all-or-nothing when one value is invalid', async () => {
    const { service, memory } = await createHarness();
    await expect(
      service.setSettingValues(
        [
          { key: settingKeys.publicBrandingAppName, value: 'Klijent Desk' },
          { key: settingKeys.publicBrandingSupportUrl, value: 'http://not-https.example.com' },
        ],
        { reason: 'Brending', actorUserId: 'admin-1' },
      ),
    ).rejects.toBeInstanceOf(SettingsError);
    expect(memory.changeLogs).toHaveLength(0);
    await expect(
      service.setSettingValues(
        [
          { key: settingKeys.publicBrandingAppName, value: 'A' },
          { key: settingKeys.publicBrandingAppName, value: 'B' },
        ],
        { reason: 'Brending', actorUserId: 'admin-1' },
      ),
    ).rejects.toBeInstanceOf(SettingsError);
  });
});

/**
 * W3.24 (`BA-settings-01`): a secret row must be ciphertext at rest, and only a
 * configured key may open it back to the value the operator typed.
 */
function expectSecretAtRest(stored: unknown, plain: string): void {
  const row = stored as { readonly isSecret?: boolean; readonly value?: unknown };
  expect(row.isSecret).toBe(true);
  expect(isEncryptedSettingSecret(row.value)).toBe(true);
  expect(row.value as string).not.toContain(plain);
  expect(
    decryptSettingSecret(row.value as string, readSettingsSecretDecryptionKeys()),
  ).toBe(plain);
}
