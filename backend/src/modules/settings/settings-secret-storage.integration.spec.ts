import { randomBytes } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { applicationSettings } from './definitions/application-settings';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { settingKeys } from './setting-keys';
import { listSettingsRegistry } from './list-settings-registry';
import { SettingsService } from './settings.service';
import { reencryptSettingsSecrets } from './settings-secret-reencrypt';
import type { SettingsSecretReencryptStore } from './settings-secret-reencrypt';

/*
  W3.24 (`BA-settings-01`) against a real PostgreSQL.

  The unit specs prove the cipher and the boundary; this one proves the sentence
  the audit actually asked for: **SQL sees only ciphertext**. The row is read
  back with raw SQL, not through Prisma's JSON decoding, so an accidental
  plaintext write cannot pass by being the same value the application returns.
*/

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

// The spec owns its database, but the key must be explicit: the harness sets
// NODE_ENV=production for some runs, where the development fallback is refused.
// It is also installed into `process.env`, because the service reads the key the
// same way the application does - the rotation below must not use a second one.
const encryptionKey = randomBytes(32).toString('base64');
const previousKey = process.env.SETTINGS_ENCRYPTION_KEY;

describeIfDatabase('settings secret storage (W3.24)', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  let service: SettingsService;
  const registry = createSettingsRegistry(applicationSettings);
  const secretKey = settingKeys.privateSmtpPassword;
  const secretValue = `smtp-${Date.now()}-secret`;
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    SETTINGS_ENCRYPTION_KEY: encryptionKey,
  } as NodeJS.ProcessEnv;

  beforeAll(() => {
    process.env.SETTINGS_ENCRYPTION_KEY = encryptionKey;
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    service = new SettingsService(
      registry,
      prisma as unknown as PrismaService,
    );
  });

  afterAll(async () => {
    await prisma.appSetting.deleteMany({ where: { key: secretKey } });
    await prisma.$disconnect();
    if (previousKey === undefined) delete process.env.SETTINGS_ENCRYPTION_KEY;
    else process.env.SETTINGS_ENCRYPTION_KEY = previousKey;
  });

  it('stores a secret as ciphertext and returns it only through the internal reader', async () => {
    await service.setSettingValue(secretKey, secretValue, {
      reason: 'W3.24 integration proof',
      actorUserId: null,
    });

    const raw = await prisma.$queryRaw<{ value: unknown }[]>`
      SELECT value FROM "AppSetting" WHERE key = ${secretKey}
    `;
    const stored = raw[0]?.value;
    expect(typeof stored).toBe('string');
    expect(stored as string).toMatch(/^enc:v1:/);
    expect(JSON.stringify(raw)).not.toContain(secretValue);

    expect(await service.getSecretForInternalUse(secretKey)).toBe(secretValue);
    // The settings screen never decrypts: it shows the placeholder and "is set".
    const listed = await listSettingsRegistry(
      prisma as unknown as PrismaService,
      registry,
    );
    expect(listed.find((row) => row.key === secretKey)).toMatchObject({
      value: '[REDACTED]',
      isSet: true,
    });
    expect(JSON.stringify(listed)).not.toContain(secretValue);
  });

  it('converts a legacy plaintext row with the rotation path and keeps it readable', async () => {
    await prisma.appSetting.update({
      where: { key: secretKey },
      data: { value: `${secretValue}-legacy` },
    });

    const store: SettingsSecretReencryptStore = {
      listRows: (afterKey, take) =>
        prisma.appSetting.findMany({
          where: {
            isSecret: true,
            ...(afterKey === null ? {} : { key: { gt: afterKey } }),
          },
          select: { key: true, value: true, updatedAt: true },
          orderBy: { key: 'asc' },
          take,
        }),
      compareAndSet: async (key, expectedUpdatedAt, nextValue) => {
        const result = await prisma.appSetting.updateMany({
          where: { key, updatedAt: expectedUpdatedAt },
          data: { value: nextValue },
        });
        return result.count === 1;
      },
    };

    const dryRun = await reencryptSettingsSecrets({ store, env, apply: false });
    expect(dryRun.unreadable).toEqual([]);
    expect(dryRun.reencrypted).toBeGreaterThanOrEqual(1);

    const applied = await reencryptSettingsSecrets({ store, env, apply: true });
    expect(applied.unreadable).toEqual([]);
    expect(applied.skippedConcurrentChange).toBe(0);

    const raw = await prisma.$queryRaw<{ value: unknown }[]>`
      SELECT value FROM "AppSetting" WHERE key = ${secretKey}
    `;
    expect(raw[0]?.value as string).toMatch(/^enc:v1:/);
    expect(JSON.stringify(raw)).not.toContain(secretValue);
    expect(await service.getSecretForInternalUse(secretKey)).toBe(`${secretValue}-legacy`);
  });
});
