import { randomBytes } from 'node:crypto';
import {
  encryptSettingSecret,
  isEncryptedSettingSecret,
  decryptSettingSecret,
} from './settings-secret-cipher';
import {
  reencryptSettingsSecrets,
  type SettingsSecretReencryptStore,
  type SettingsSecretRow,
} from './settings-secret-reencrypt';

const currentKey = randomBytes(32);
const oldKey = randomBytes(32);
const env = {
  NODE_ENV: 'test',
  SETTINGS_ENCRYPTION_KEY: currentKey.toString('base64'),
  SETTINGS_ENCRYPTION_KEY_PREVIOUS: oldKey.toString('base64'),
} as NodeJS.ProcessEnv;

type Row = Omit<SettingsSecretRow, 'value'> & { value: unknown };

function store(rows: Row[], options: { readonly casFails?: boolean } = {}) {
  const writes: { key: string; value: string }[] = [];
  const store: SettingsSecretReencryptStore = {
    listRows: async (afterKey, take) => {
      const ordered = [...rows].sort((left, right) => left.key.localeCompare(right.key));
      const rest = afterKey === null ? ordered : ordered.filter((row) => row.key > afterKey);
      return rest.slice(0, take);
    },
    compareAndSet: async (key, expectedUpdatedAt, nextValue) => {
      const row = rows.find((candidate) => candidate.key === key);
      if (row === undefined || row.updatedAt.getTime() !== expectedUpdatedAt.getTime()) return false;
      if (options.casFails === true) return false;
      row.value = nextValue;
      writes.push({ key, value: nextValue });
      return true;
    },
  };
  return { store, rows, writes };
}

function row(key: string, value: unknown): Row {
  return { key, value, updatedAt: new Date('2026-12-05T10:00:00.000Z') };
}

describe('settings secret re-encryption (W3.24 rotation and backfill)', () => {
  it('converts legacy plaintext rows and leaves current envelopes alone', async () => {
    const legacy = row('a.legacy', 'plain-secret');
    const fresh = row('b.fresh', encryptSettingSecret('current-secret', currentKey));
    const old = row('c.old', encryptSettingSecret('old-secret', oldKey));
    const { store: reencryptStore, rows: all, writes } = store([legacy, fresh, old]);

    const report = await reencryptSettingsSecrets({ store: reencryptStore, env, apply: true });

    expect(report).toMatchObject({
      scannedRows: 3,
      alreadyCurrent: 1,
      reencrypted: 2,
      skippedConcurrentChange: 0,
      unreadable: [],
    });
    expect(writes.map((write) => write.key)).toEqual(['a.legacy', 'c.old']);
    // Both converted rows now open with the current key only.
    for (const key of ['a.legacy', 'c.old']) {
      const value = all.find((candidate) => candidate.key === key)!.value as string;
      expect(isEncryptedSettingSecret(value)).toBe(true);
      expect(decryptSettingSecret(value, [currentKey])).toBe(
        key === 'a.legacy' ? 'plain-secret' : 'old-secret',
      );
    }
    // The current envelope is not rewritten: `updatedAt` keeps meaning "operator changed this".
    expect(all.find((candidate) => candidate.key === 'b.fresh')!.value).toBe(fresh.value);
  });

  it('dry run reports what it would do and writes nothing', async () => {
    const legacy = row('a.legacy', 'plain-secret');
    const { store: reencryptStore, writes } = store([legacy]);
    const report = await reencryptSettingsSecrets({ store: reencryptStore, env, apply: false });
    expect(report.reencrypted).toBe(1);
    expect(writes).toEqual([]);
    expect(legacy.value).toBe('plain-secret');
  });

  it('reports an unreadable envelope instead of dropping it', async () => {
    const foreign = row('a.foreign', encryptSettingSecret('other', randomBytes(32)));
    const unreadable = row('b.garbage', 'enc:v1:not:an:envelope');
    const { store: reencryptStore, writes } = store([foreign, unreadable]);
    const report = await reencryptSettingsSecrets({ store: reencryptStore, env, apply: true });
    expect(report.reencrypted).toBe(0);
    expect(report.unreadable.map((entry) => entry.key)).toEqual(['a.foreign', 'b.garbage']);
    expect(writes).toEqual([]);
  });

  it('skips a row that changed under it instead of overwriting the newer value', async () => {
    const legacy = row('a.legacy', 'plain-secret');
    const { store: reencryptStore } = store([legacy], { casFails: true });
    const report = await reencryptSettingsSecrets({ store: reencryptStore, env, apply: true });
    expect(report.skippedConcurrentChange).toBe(1);
    expect(legacy.value).toBe('plain-secret');
  });

  it('pages through more rows than one batch', async () => {
    const rows = Array.from({ length: 5 }, (_, index) => row(`k${index}`, `plain-${index}`));
    const { store: reencryptStore } = store(rows);
    const report = await reencryptSettingsSecrets({
      store: reencryptStore,
      env,
      apply: true,
      batchSize: 2,
    });
    expect(report.scannedRows).toBe(5);
    expect(report.reencrypted).toBe(5);
  });

  it('refuses to run without a current key', async () => {
    const { store: reencryptStore } = store([row('a', 'plain')]);
    await expect(
      reencryptSettingsSecrets({
        store: reencryptStore,
        env: { NODE_ENV: 'production' } as NodeJS.ProcessEnv,
        apply: true,
      }),
    ).rejects.toThrow(/SETTINGS_ENCRYPTION_KEY/);
  });
});
