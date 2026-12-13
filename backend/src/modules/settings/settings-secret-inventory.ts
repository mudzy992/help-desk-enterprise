import { createHash } from 'node:crypto';
import {
  decryptSettingSecret,
  encryptSettingSecret,
  isEncryptedSettingSecret,
  readPreviousSettingsSecretKey,
  readSettingsSecretDecryptionKeys,
  readSettingsSecretKey,
} from './settings-secret-cipher';
import { readMfaEncryptionKey } from '../authentication/security/mfa-secret-cipher';

/**
 * W3.94 (`BA-settings-12`): read the `AppSetting` rows the application treats as
 * `secret` and say, per key, which representation the column holds.
 *
 * Why this exists next to `settings-secret-reencrypt.ts` (W3.24): that module
 * converts a row and counts, but it cannot tell an operator *which* key is in
 * which state — it reports `already_current` / `reencrypted` as numbers. The
 * defect fixed in this package changed where the envelope is opened, not what is
 * stored, so the question an operator now asks is "does every secret row hold an
 * envelope this installation can open?" — per key, before and after a repair.
 *
 * Two invariants the report is built on:
 *
 * - a state is decided by what the column holds and what the key chain opens,
 *   never by decrypting "best effort" — an envelope no key opens is `unreadable`,
 *   not `plaintext`;
 * - a repair is verified by reading the row back and comparing the **plaintext**
 *   it yields with the plaintext read before the write. A rotation that writes a
 *   row the application then cannot open is therefore reported as `failed`, and
 *   the operator's hand-entered secret is proven to still work afterwards.
 */

export type SettingsSecretInventoryState =
  /** Envelope that the installation's current key opens. */
  | 'ok'
  /** Envelope that only a previous key opens: rotation was started, not finished. */
  | 'previous-key'
  /** `enc:v1:` shaped, but no configured key (or no key at all) opens it. */
  | 'unreadable'
  /** `enc:v1:` shaped but not a valid envelope (hand-edited row). */
  | 'malformed'
  /** Stored in the clear — written before W3.24, or typed straight into the table. */
  | 'plaintext'
  /** Empty string: "switched off", nothing to encrypt. */
  | 'empty'
  /** A `secret` row whose value is not a string at all. */
  | 'non-string';

/** States that a repair can bring to `ok` (or that need no repair). */
export const repairableSettingsSecretStates: readonly SettingsSecretInventoryState[] = [
  'plaintext',
  'previous-key',
];

export type SettingsSecretInventoryEntry = {
  readonly key: string;
  readonly state: SettingsSecretInventoryState;
  readonly updatedAt: Date;
};

export type SettingsSecretInventoryRow = {
  readonly key: string;
  readonly value: unknown;
  readonly updatedAt: Date;
};

export type SettingsSecretInventoryStore = {
  readonly listSecretRows: (
    afterKey: string | null,
    take: number,
  ) => Promise<readonly SettingsSecretInventoryRow[]>;
  /** Returns the row as it is stored now, for read-back verification. */
  readonly readSecretRow: (
    key: string,
  ) => Promise<SettingsSecretInventoryRow | null>;
  /** Compare-and-set on `updatedAt`; a concurrent save makes this match nothing. */
  readonly compareAndSet: (
    key: string,
    expectedUpdatedAt: Date,
    nextValue: string,
  ) => Promise<boolean>;
};

/**
 * Where the current key comes from. A repair run with the development fallback key
 * (non-production, no `SETTINGS_ENCRYPTION_KEY`, no `MFA_ENCRYPTION_KEY`) writes
 * envelopes that only an installation on the same fallback can open - correct for
 * a demo stack, catastrophic for anything else - so the state is reported and the
 * CLI refuses to write without an explicit acknowledgement.
 */
export type SettingsSecretKeySource = 'explicit' | 'mfa-derived' | 'development' | 'none';

export function settingsSecretKeySource(
  env: NodeJS.ProcessEnv = process.env,
): SettingsSecretKeySource {
  if (readSettingsSecretKey(env) === null) return 'none';
  if ((env.SETTINGS_ENCRYPTION_KEY ?? '').trim().length > 0) return 'explicit';
  if (readMfaEncryptionKey(env.MFA_ENCRYPTION_KEY) !== null) return 'mfa-derived';
  return 'development';
}

export type SettingsSecretInventoryReport = {
  readonly entries: readonly SettingsSecretInventoryEntry[];
  readonly counts: Readonly<Record<SettingsSecretInventoryState, number>>;
  /** True when every row is in a state the application reads correctly. */
  readonly settled: boolean;
  /** The key id an operator confirms before a repair (`--confirm-key-id`). */
  readonly keyId: string | null;
  readonly hasCurrentKey: boolean;
  readonly keySource: SettingsSecretKeySource;
};

export type SettingsSecretRepairReport = {
  readonly repaired: readonly string[];
  readonly verified: number;
  readonly skippedConcurrentChange: readonly string[];
  /** Rows the repair produced that do not read back to the same plaintext. */
  readonly failed: readonly string[];
  readonly untouched: readonly SettingsSecretInventoryEntry[];
};

export const settingsSecretInventoryBatchSize = 200;

/**
 * A short, non-secret fingerprint of the current key: the operator pastes it into
 * `--confirm-key-id`, which proves the script and the application boot with the
 * same `SETTINGS_ENCRYPTION_KEY`. It is a hash prefix of a 256-bit key, not the
 * key and not key material that can be used to derive it.
 */
export function settingsSecretKeyId(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const key = readSettingsSecretKey(env);
  if (key === null) return null;
  return createHash('sha256').update(key).digest('hex').slice(0, 12);
}

export function classifySettingsSecretValue(
  value: unknown,
  env: NodeJS.ProcessEnv = process.env,
): SettingsSecretInventoryState {
  if (value === null || value === undefined) return 'empty';
  if (typeof value !== 'string') return 'non-string';
  if (value.length === 0) return 'empty';
  if (!isEncryptedSettingSecret(value)) return 'plaintext';

  /*
    Shape first, key second. The envelope is `enc:v1:<iv>:<tag>:<data>`; a row
    that is not that shape cannot be opened by *any* key, so no rotation will
    ever fix it and a human has to look — that is the difference between
    `malformed` and `unreadable`, and it is decided here rather than from an
    error class, which the cipher leaves implementation-defined.
  */
  const parts = value.split(':');
  if (
    parts.length !== 5 ||
    parts[0] !== 'enc' ||
    parts[1] !== 'v1' ||
    !parts[2] ||
    !parts[3]
  ) {
    return 'malformed';
  }

  const current = readSettingsSecretKey(env);
  if (current !== null) {
    try {
      decryptSettingSecret(value, [current]);
      return 'ok';
    } catch {
      // A wrong key is a hard GCM failure; fall through to the previous key.
    }
  }
  const previous = readPreviousSettingsSecretKey(env);
  if (previous !== null) {
    try {
      decryptSettingSecret(value, [previous]);
      return 'previous-key';
    } catch {
      // fall through to "unreadable"
    }
  }
  return 'unreadable';
}

function emptyCounts(): Record<SettingsSecretInventoryState, number> {
  return {
    ok: 0,
    'previous-key': 0,
    unreadable: 0,
    malformed: 0,
    plaintext: 0,
    empty: 0,
    'non-string': 0,
  };
}

/** Reads the rows the application treats as `secret` (`isSecret: true`). */
export async function inventorySettingsSecrets(input: {
  readonly store: SettingsSecretInventoryStore;
  readonly env?: NodeJS.ProcessEnv;
  readonly batchSize?: number;
}): Promise<SettingsSecretInventoryReport> {
  const env = input.env ?? process.env;
  const batchSize = input.batchSize ?? settingsSecretInventoryBatchSize;
  const entries: SettingsSecretInventoryEntry[] = [];
  const counts = emptyCounts();

  let afterKey: string | null = null;
  for (;;) {
    const rows = await input.store.listSecretRows(afterKey, batchSize);
    if (rows.length === 0) break;
    afterKey = rows[rows.length - 1]?.key ?? null;
    for (const row of rows) {
      const state = classifySettingsSecretValue(row.value, env);
      counts[state] += 1;
      entries.push({ key: row.key, state, updatedAt: row.updatedAt });
    }
    if (rows.length < batchSize) break;
  }

  return {
    entries,
    counts,
    settled: entries.every(
      (entry) =>
        entry.state === 'ok' ||
        entry.state === 'empty' ||
        // A not-yet-encrypted row still works: `readStoredSettingValue` returns
        // plaintext as-is. It is reported, not treated as broken.
        entry.state === 'plaintext',
    ),
    keyId: settingsSecretKeyId(env),
    hasCurrentKey: readSettingsSecretKey(env) !== null,
    keySource: settingsSecretKeySource(env),
  };
}

/**
 * Brings every row the repair understands to `ok` and proves each write by
 * reading it back:
 *
 * - `plaintext` → encrypted with the current key (the operator's hand-entered
 *   LDAPS bind password included — this is the only place it stops being
 *   plaintext, and it is done deliberately, with the plaintext compared before
 *   and after);
 * - `previous-key` → decrypted with the previous key, re-encrypted with the
 *   current one;
 * - `unreadable` / `malformed` / `non-string` → never touched, reported, because
 *   a rewrite would destroy the only copy of a value nobody can read.
 */
export async function repairSettingsSecrets(input: {
  readonly store: SettingsSecretInventoryStore;
  readonly env?: NodeJS.ProcessEnv;
  readonly batchSize?: number;
}): Promise<SettingsSecretRepairReport> {
  const env = input.env ?? process.env;
  const current = readSettingsSecretKey(env);
  if (current === null) {
    throw new Error(
      'No settings encryption key: set SETTINGS_ENCRYPTION_KEY or MFA_ENCRYPTION_KEY',
    );
  }
  const keys = readSettingsSecretDecryptionKeys(env);
  const batchSize = input.batchSize ?? settingsSecretInventoryBatchSize;

  const repaired: string[] = [];
  const skippedConcurrentChange: string[] = [];
  const failed: string[] = [];
  const untouched: SettingsSecretInventoryEntry[] = [];
  let verified = 0;

  let afterKey: string | null = null;
  for (;;) {
    const rows = await input.store.listSecretRows(afterKey, batchSize);
    if (rows.length === 0) break;
    afterKey = rows[rows.length - 1]?.key ?? null;
    for (const row of rows) {
      const state = classifySettingsSecretValue(row.value, env);
      if (state !== 'plaintext' && state !== 'previous-key') {
        if (state !== 'ok' && state !== 'empty') {
          untouched.push({ key: row.key, state, updatedAt: row.updatedAt });
        }
        continue;
      }
      const plaintext =
        state === 'plaintext'
          ? (row.value as string)
          : decryptSettingSecret(row.value as string, keys);
      const next = encryptSettingSecret(plaintext, current);
      const applied = await input.store.compareAndSet(
        row.key,
        row.updatedAt,
        next,
      );
      if (!applied) {
        skippedConcurrentChange.push(row.key);
        continue;
      }
      repaired.push(row.key);
      const readBack = await input.store.readSecretRow(row.key);
      const stored = readBack?.value;
      if (!isEncryptedSettingSecret(stored)) {
        failed.push(row.key);
        continue;
      }
      try {
        if (decryptSettingSecret(stored, [current]) !== plaintext) {
          failed.push(row.key);
          continue;
        }
        verified += 1;
      } catch {
        failed.push(row.key);
      }
    }
    if (rows.length < batchSize) break;
  }

  return { repaired, verified, skippedConcurrentChange, failed, untouched };
}
