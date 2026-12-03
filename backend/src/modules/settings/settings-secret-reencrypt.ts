import {
  decryptSettingSecret,
  encryptSettingSecret,
  isEncryptedSettingSecret,
  needsSettingsSecretRekey,
  readSettingsSecretDecryptionKeys,
  readSettingsSecretKey,
} from './settings-secret-cipher';

/**
 * W3.24 (`BA-settings-01`): rotation and backfill for stored settings secrets.
 *
 * Two rows need a new envelope: a **legacy plaintext** row written before this
 * package, and an envelope that only opens with a previous key. Both are
 * re-encrypted with the current key; a row that already opens with it is left
 * alone (and not rewritten, so `updatedAt` keeps meaning "the operator changed
 * this").
 *
 * The write is a compare-and-set on `updatedAt`: a concurrent settings save
 * bumps it, the update then matches nothing and the row is reported as
 * `skippedConcurrentChange` instead of being overwritten with a stale value.
 */

export type SettingsSecretRow = {
  readonly key: string;
  readonly value: unknown;
  readonly updatedAt: Date;
};

export type SettingsSecretReencryptStore = {
  readonly listRows: (
    afterKey: string | null,
    take: number,
  ) => Promise<readonly SettingsSecretRow[]>;
  /** Returns false when the row changed since it was read. */
  readonly compareAndSet: (
    key: string,
    expectedUpdatedAt: Date,
    nextValue: string,
  ) => Promise<boolean>;
};

export type SettingsSecretReencryptReport = {
  readonly scannedRows: number;
  readonly alreadyCurrent: number;
  readonly reencrypted: number;
  readonly skippedConcurrentChange: number;
  readonly unreadable: readonly { readonly key: string }[];
};

export const settingsSecretReencryptBatchSize = 200;

export async function reencryptSettingsSecrets(input: {
  readonly store: SettingsSecretReencryptStore;
  readonly env?: NodeJS.ProcessEnv;
  readonly apply: boolean;
  readonly batchSize?: number;
}): Promise<SettingsSecretReencryptReport> {
  const env = input.env ?? process.env;
  const current = readSettingsSecretKey(env);
  const batchSize = input.batchSize ?? settingsSecretReencryptBatchSize;
  if (current === null) {
    throw new Error(
      'No settings encryption key: set SETTINGS_ENCRYPTION_KEY or MFA_ENCRYPTION_KEY',
    );
  }
  const keys = readSettingsSecretDecryptionKeys(env);

  let scannedRows = 0;
  let alreadyCurrent = 0;
  let reencrypted = 0;
  let skippedConcurrentChange = 0;
  const unreadable: { key: string }[] = [];

  let afterKey: string | null = null;
  for (;;) {
    const rows = await input.store.listRows(afterKey, batchSize);
    if (rows.length === 0) break;
    afterKey = rows[rows.length - 1]?.key ?? null;
    for (const row of rows) {
      scannedRows += 1;
      const stored = row.value;
      if (typeof stored !== 'string' || stored.length === 0) continue;
      if (isEncryptedSettingSecret(stored) && !needsSettingsSecretRekey(stored, env)) {
        alreadyCurrent += 1;
        continue;
      }
      let plain: string;
      try {
        plain = isEncryptedSettingSecret(stored)
          ? decryptSettingSecret(stored, keys)
          : stored;
      } catch {
        unreadable.push({ key: row.key });
        continue;
      }
      const next = encryptSettingSecret(plain, current);
      reencrypted += 1;
      if (!input.apply) continue;
      const applied = await input.store.compareAndSet(
        row.key,
        row.updatedAt,
        next,
      );
      if (!applied) {
        skippedConcurrentChange += 1;
      }
    }
    if (rows.length < batchSize) break;
  }

  return {
    scannedRows,
    alreadyCurrent,
    reencrypted,
    skippedConcurrentChange,
    unreadable,
  };
}
