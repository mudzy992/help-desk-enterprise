import { randomBytes } from 'node:crypto';
import {
  classifySettingsSecretValue,
  inventorySettingsSecrets,
  repairSettingsSecrets,
  settingsSecretKeyId,
  type SettingsSecretInventoryRow,
  type SettingsSecretInventoryStore,
} from './settings-secret-inventory';
import { encryptSettingSecret, readSettingsSecretKey } from './settings-secret-cipher';
import { readStoredSettingValue } from './settings-secret-storage';

/**
 * W3.94 (`BA-settings-12`): the inventory is the answer to "which keys can stop
 * working", so its classification has to be exact — a row it calls `ok` is a row
 * the application can read, and a row it calls `plaintext` is a row that still
 * works but is not encrypted yet.
 */
const env = {
  NODE_ENV: 'test',
  SETTINGS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
} as NodeJS.ProcessEnv;

const otherEnv = {
  NODE_ENV: 'test',
  SETTINGS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
} as NodeJS.ProcessEnv;

function envelopeOf(plain: string, from: NodeJS.ProcessEnv = env): string {
  return encryptSettingSecret(plain, readSettingsSecretKey(from));
}

function createStore(rows: readonly { key: string; value: unknown }[]) {
  const table = new Map<string, SettingsSecretInventoryRow>(
    rows.map((row) => [
      row.key,
      { key: row.key, value: row.value, updatedAt: new Date('2026-01-01T00:00:00Z') },
    ]),
  );
  let writes = 0;
  const store: SettingsSecretInventoryStore = {
    listSecretRows: async (afterKey, take) =>
      [...table.values()]
        .filter((row) => (afterKey === null ? true : row.key > afterKey))
        .sort((left, right) => left.key.localeCompare(right.key))
        .slice(0, take),
    readSecretRow: async (key) => table.get(key) ?? null,
    compareAndSet: async (key, expectedUpdatedAt, nextValue) => {
      const current = table.get(key);
      if (current === undefined) return false;
      if (current.updatedAt.getTime() !== expectedUpdatedAt.getTime()) return false;
      writes += 1;
      table.set(key, {
        key,
        value: nextValue,
        updatedAt: new Date(expectedUpdatedAt.getTime() + writes),
      });
      return true;
    },
  };
  return { store, table, get writes() { return writes; } };
}

describe('settings secret inventory (W3.94, BA-settings-12)', () => {
  it('classifies every representation the column can hold', () => {
    expect(classifySettingsSecretValue(envelopeOf('current'), env)).toBe('ok');
    expect(classifySettingsSecretValue('typed-by-hand', env)).toBe('plaintext');
    expect(classifySettingsSecretValue('', env)).toBe('empty');
    expect(classifySettingsSecretValue(null, env)).toBe('empty');
    expect(classifySettingsSecretValue(42, env)).toBe('non-string');
    expect(classifySettingsSecretValue('enc:v1:not-a-real-envelope', env)).toBe(
      'malformed',
    );
    expect(classifySettingsSecretValue(envelopeOf('foreign', otherEnv), env)).toBe(
      'unreadable',
    );
    expect(
      classifySettingsSecretValue(envelopeOf('foreign', otherEnv), {
        ...env,
        SETTINGS_ENCRYPTION_KEY_PREVIOUS: otherEnv.SETTINGS_ENCRYPTION_KEY,
      } as NodeJS.ProcessEnv),
    ).toBe('previous-key');
  });

  it('reports per key, and counts plaintext as readable-but-not-yet-encrypted', async () => {
    const { store } = createStore([
      { key: 'private.auth.adBindPassword', value: 'P@ssw0rd-ldaps-plain' },
      { key: 'private.smtp.password', value: envelopeOf('smtp') },
      { key: 'private.security.captcha.secretKey', value: envelopeOf('captcha', otherEnv) },
      { key: 'private.reports.packsJson', value: '{"pack":1}' },
    ]);

    const report = await inventorySettingsSecrets({ store, env });

    expect(report.entries.map((entry) => [entry.key, entry.state])).toEqual([
      ['private.auth.adBindPassword', 'plaintext'],
      ['private.reports.packsJson', 'plaintext'],
      ['private.security.captcha.secretKey', 'unreadable'],
      ['private.smtp.password', 'ok'],
    ]);
    expect(report.counts).toMatchObject({ ok: 1, plaintext: 2, unreadable: 1 });
    // A plaintext row works (it is read as-is), an unreadable envelope does not.
    expect(report.settled).toBe(false);
    expect(report.hasCurrentKey).toBe(true);
    expect(report.keyId).toMatch(/^[0-9a-f]{12}$/);
  });

  it('encrypts the hand-entered plaintext row and proves it still reads back', async () => {
    const { store, table } = createStore([
      { key: 'private.auth.adBindPassword', value: 'P@ssw0rd-ldaps-plain' },
      { key: 'private.smtp.password', value: envelopeOf('smtp') },
      { key: 'private.security.captcha.secretKey', value: envelopeOf('captcha', otherEnv) },
    ]);

    const repair = await repairSettingsSecrets({ store, env });

    expect(repair.repaired).toEqual(['private.auth.adBindPassword']);
    expect(repair.verified).toBe(1);
    expect(repair.failed).toEqual([]);
    expect(repair.untouched.map((entry) => [entry.key, entry.state])).toEqual([
      ['private.security.captcha.secretKey', 'unreadable'],
    ]);

    const stored = table.get('private.auth.adBindPassword')?.value;
    expect(String(stored).startsWith('enc:v1:')).toBe(true);
    expect(stored).not.toBe('P@ssw0rd-ldaps-plain');

    // After the write the row classifies as `ok`, and the application's read path
    // still yields the same password, which is what LDAPS needs.
    const after = await inventorySettingsSecrets({ store, env });
    expect(after.counts.ok).toBe(2);
    expect(after.counts.plaintext).toBe(0);
    expect(
      readStoredSettingValue(
        { visibility: 'secret', key: 'private.auth.adBindPassword' } as never,
        stored,
        env,
      ),
    ).toBe('P@ssw0rd-ldaps-plain');
  });

  it('re-encrypts a previous-key envelope with the current key', async () => {
    const rotating = {
      ...env,
      SETTINGS_ENCRYPTION_KEY_PREVIOUS: otherEnv.SETTINGS_ENCRYPTION_KEY,
    } as NodeJS.ProcessEnv;
    const { store, table } = createStore([
      { key: 'private.smtp.password', value: envelopeOf('old-key-secret', otherEnv) },
    ]);

    const repair = await repairSettingsSecrets({ store, env: rotating });

    expect(repair.repaired).toEqual(['private.smtp.password']);
    expect(repair.verified).toBe(1);
    expect(
      classifySettingsSecretValue(table.get('private.smtp.password')?.value, env),
    ).toBe('ok');
  });

  it('never touches a row no key opens, and reports it', async () => {
    const { store, table } = createStore([
      { key: 'private.security.captcha.secretKey', value: envelopeOf('captcha', otherEnv) },
    ]);
    const before = table.get('private.security.captcha.secretKey')?.value;

    const repair = await repairSettingsSecrets({ store, env });

    expect(repair.repaired).toEqual([]);
    expect(repair.untouched.map((entry) => entry.key)).toEqual([
      'private.security.captcha.secretKey',
    ]);
    expect(table.get('private.security.captcha.secretKey')?.value).toBe(before);
  });

  it('skips a row a concurrent save changed, instead of overwriting it', async () => {
    const { store } = createStore([
      { key: 'private.smtp.password', value: 'plain-written-by-someone' },
    ]);
    const racing: SettingsSecretInventoryStore = {
      ...store,
      compareAndSet: async () => false,
    };

    const repair = await repairSettingsSecrets({ store: racing, env });

    expect(repair.repaired).toEqual([]);
    expect(repair.skippedConcurrentChange).toEqual(['private.smtp.password']);
  });

  it('refuses to repair, rather than guessing, without a key', async () => {
    const { store } = createStore([{ key: 'private.smtp.password', value: 'plain' }]);
    await expect(
      repairSettingsSecrets({ store, env: { NODE_ENV: 'production' } as NodeJS.ProcessEnv }),
    ).rejects.toThrow(/SETTINGS_ENCRYPTION_KEY/);
    expect(settingsSecretKeyId({ NODE_ENV: 'production' } as NodeJS.ProcessEnv)).toBeNull();
  });
});
