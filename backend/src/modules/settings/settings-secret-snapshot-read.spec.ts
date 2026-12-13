import { randomBytes } from 'node:crypto';
import { runWithRequestId } from '../../common/request-context/request-context.storage';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { applicationSettings } from './definitions/application-settings';
import { createInMemorySettingsPrisma } from './create-in-memory-settings-prisma';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { settingKeys } from './setting-keys';
import { SettingsService } from './settings.service';
import {
  isEncryptedSettingSecret,
  readSettingsSecretKey,
} from './settings-secret-cipher';
import { resetSettingsSecretMetricsForTests } from './settings-secret-metrics';
import { resetSettingsSnapshots } from './settings-snapshot';

/**
 * W3.94 (`BA-settings-12`): the snapshot read path must open a secret envelope.
 *
 * The defect: inside a request `resolveValue` answered from the per-request listing,
 * which holds the raw column, and validated that value as if it were the setting.
 * A `secret` key therefore returned `enc:v1:<keyId>:<iv>:<tag>:<ct>` to every
 * loader that ran in an HTTP request, while the very same key returned plaintext
 * outside one. The fix routes both branches through `readStoredSettingValue`.
 *
 * The tests are written against the *representations*, not the implementation:
 * "inside == outside", "the envelope never escapes", "the stored row is still
 * ciphertext", and "a legacy plaintext row — the hand-entered LDAPS bind password —
 * keeps working".
 */
process.env.SETTINGS_ENCRYPTION_KEY =
  process.env.SETTINGS_ENCRYPTION_KEY ?? randomBytes(32).toString('base64');

const registry = createSettingsRegistry(applicationSettings);

function createService() {
  const memory = createInMemorySettingsPrisma();
  const service = new SettingsService(
    registry,
    memory.prisma as unknown as PrismaService,
  );
  return { memory, service };
}

/** What the column holds, read exactly as the snapshot listing reads it. */
async function storedColumn(
  memory: ReturnType<typeof createInMemorySettingsPrisma>,
  key: string,
): Promise<unknown> {
  const rows = await memory.prisma.appSetting.findMany({
    select: { key: true, value: true },
  });
  return rows.find((row) => row.key === key)?.value;
}

const mutation = { reason: 'W3.94 proof', actorUserId: 'admin-1' };

describe('settings secret reads inside a request (W3.94, BA-settings-12)', () => {
  beforeEach(() => {
    resetSettingsSnapshots();
    resetSettingsSecretMetricsForTests();
  });

  it('answers plaintext inside a request, exactly like outside one', async () => {
    const { memory, service } = createService();
    await service.setSettingValue(
      settingKeys.privateSmtpPassword,
      'hunter2-smtp',
      mutation,
    );
    // The row on disk is the envelope: there is no plaintext to be served.
    const stored = await storedColumn(memory, settingKeys.privateSmtpPassword);
    expect(isEncryptedSettingSecret(stored)).toBe(true);

    const outside = await service.getSecretForInternalUse(
      settingKeys.privateSmtpPassword,
    );
    const inside = await runWithRequestId('request-w394-1', () =>
      service.getSecretForInternalUse(settingKeys.privateSmtpPassword),
    );

    expect(outside).toBe('hunter2-smtp');
    expect(inside).toBe('hunter2-smtp');
    expect(inside).toBe(outside);
    expect(String(inside)).not.toContain('enc:v1:');
  });

  it('never serves an envelope, even when the listing is reused across requests', async () => {
    const { service } = createService();
    await service.setSettingValue(
      settingKeys.privateSmtpPassword,
      'shared-listing-secret',
      mutation,
    );
    // Two request ids: the second one answers from the shared listing instead of
    // reading the table again, which is the path that used to answer with ciphertext.
    const first = await runWithRequestId('request-w394-2a', () =>
      service.getSecretForInternalUse(settingKeys.privateSmtpPassword),
    );
    const second = await runWithRequestId('request-w394-2b', () =>
      service.getSecretForInternalUse(settingKeys.privateSmtpPassword),
    );

    expect(first).toBe('shared-listing-secret');
    expect(second).toBe('shared-listing-secret');
  });

  it('keeps a hand-entered plaintext row working (the LDAPS bind password)', async () => {
    const { memory, service } = createService();
    /*
      The operator's own case: `private.auth.adBindPassword` was typed into the
      database as plaintext, before W3.24 encrypted writes. `readStoredSettingValue`
      returns a non-envelope string as-is, so the read must keep answering the
      password — and must not "fix" the row behind the operator's back.
    */
    await memory.prisma.appSetting.upsert({
      where: { key: settingKeys.privateAuthAdBindPassword },
      create: {
        key: settingKeys.privateAuthAdBindPassword,
        value: 'P@ssw0rd-ldaps-plain',
        scope: 'private',
        isSecret: true,
        description: 'legacy plaintext row',
      },
      update: {
        value: 'P@ssw0rd-ldaps-plain',
        scope: 'private',
        isSecret: true,
        description: 'legacy plaintext row',
      },
    });

    const inside = await runWithRequestId('request-w394-3', () =>
      service.getSecretForInternalUse(settingKeys.privateAuthAdBindPassword),
    );

    expect(inside).toBe('P@ssw0rd-ldaps-plain');
    await expect(
      storedColumn(memory, settingKeys.privateAuthAdBindPassword),
    ).resolves.toBe('P@ssw0rd-ldaps-plain');
  });

  it('opens a JSON secret in a request instead of returning its ciphertext', async () => {
    /*
      Not every secret key is a scalar: the OU-mapping overrides (the key the
      reproduction used) and the reports/redaction/required-field JSON keys are
      validated by *parsing* them, so a ciphertext answer is a parse failure, not
      just a wrong string.
    */
    const { service } = createService();
    await service.setSettingValue(
      settingKeys.privateAuthOuMappingOverridesJson,
      '{"ou=sales,dc=example,dc=com":"sales"}',
      mutation,
    );

    const inside = await runWithRequestId('request-w394-4', () =>
      service.getSecretForInternalUse(
        settingKeys.privateAuthOuMappingOverridesJson,
      ),
    );

    expect(
      typeof inside === 'string' ? JSON.parse(inside) : inside,
    ).toEqual({ 'ou=sales,dc=example,dc=com': 'sales' });
  });

  it('fails closed inside a request when the envelope cannot be opened', async () => {
    const { service } = createService();
    await service.setSettingValue(
      settingKeys.privateSmtpPassword,
      'written-under-rotated-key',
      mutation,
    );

    const previous = process.env.SETTINGS_ENCRYPTION_KEY;
    const previousFallback = process.env.SETTINGS_ENCRYPTION_KEY_PREVIOUS;
    const rotated = randomBytes(32).toString('base64');
    process.env.SETTINGS_ENCRYPTION_KEY = rotated;
    delete process.env.SETTINGS_ENCRYPTION_KEY_PREVIOUS;
    try {
      expect(readSettingsSecretKey(process.env)?.toString('base64')).toBe(
        rotated,
      );
      // A key mismatch is an error, never an empty string and never the envelope:
      // "switched off" and "unreadable" must stay distinguishable.
      await expect(
        runWithRequestId('request-w394-5', () =>
          service.getSecretForInternalUse(settingKeys.privateSmtpPassword),
        ),
      ).rejects.toThrow();
    } finally {
      process.env.SETTINGS_ENCRYPTION_KEY = previous;
      if (previousFallback === undefined) {
        delete process.env.SETTINGS_ENCRYPTION_KEY_PREVIOUS;
      } else {
        process.env.SETTINGS_ENCRYPTION_KEY_PREVIOUS = previousFallback;
      }
    }
  });
});
