import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { readMfaEncryptionKey } from '../authentication/security/mfa-secret-cipher';

/**
 * W3.24 (`BA-settings-01`): settings whose registry visibility is `secret` are
 * stored as **ciphertext**, not as plaintext JSON.
 *
 * Envelope format: `enc:v1:<iv b64>:<tag b64>:<ciphertext b64>` (AES-256-GCM,
 * random 96-bit IV, 128-bit tag). The `enc:` prefix is what separates
 * ciphertext from a row written before this package: an un-prefixed string is
 * read as legacy plaintext and re-encrypted the next time it is written (or by
 * `secrets.js reencrypt-settings --apply`).
 *
 * Key chain, first match wins:
 *
 * 1. `SETTINGS_ENCRYPTION_KEY` - the explicit key (`openssl rand -base64 32`,
 *    or `base64:<bytes>` to pin derived bytes).
 * 2. HKDF-SHA256 of `MFA_ENCRYPTION_KEY` under `settingsSecretKdfLabel` - so an
 *    installation that already has MFA configured encrypts settings without
 *    provisioning anything new, and an existing deployment does not go dark on
 *    the first secret write after the upgrade.
 * 3. `SETTINGS_ENCRYPTION_KEY_PREVIOUS` - read-only, for rotation.
 * 4. a **development-only** constant key, when `NODE_ENV !== 'production'`, so
 *    unit and end-to-end runs still exercise real AES-GCM instead of a
 *    plaintext branch. Production never reaches it: `validateRuntimeEnvironment`
 *    already refuses to boot without a valid `MFA_ENCRYPTION_KEY`, so step 2
 *    always produces a key there.
 *
 * With none of them a secret cannot be **written**:
 * `encryptSettingSecret` throws `SettingsSecretKeyMissingError` and the write
 * fails instead of silently storing plaintext. Reading a legacy plaintext row
 * still works, so a half-configured installation can still boot and be fixed.
 */

export const settingsSecretEnvelopePrefix = 'enc:v1:';
export const settingsSecretKdfLabel = 'service-desk:settings-secret:v1';
const base64SecretPrefix = 'base64:';

export class SettingsSecretKeyMissingError extends Error {
  constructor() {
    super(
      'No settings encryption key: set SETTINGS_ENCRYPTION_KEY (32 bytes, base64) or MFA_ENCRYPTION_KEY',
    );
    this.name = 'SettingsSecretKeyMissingError';
  }
}

export class SettingsSecretFormatError extends Error {
  constructor(detail: string) {
    super(`Unsupported settings secret envelope: ${detail}`);
    this.name = 'SettingsSecretFormatError';
  }
}

/** Parses `base64:<bytes>` or a bare 32-byte base64 string; null when unusable. */
function readKey(raw: string | undefined): Buffer | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const bytes = Buffer.from(
    trimmed.startsWith(base64SecretPrefix)
      ? trimmed.slice(base64SecretPrefix.length)
      : trimmed,
    'base64',
  );
  return bytes.length === 32 ? bytes : null;
}

/**
 * The current write key. Explicit key first, then the MFA-derived one; the
 * derived key is product-keyed by `settingsSecretKdfLabel`, so rotating
 * MFA_ENCRYPTION_KEY without rotating settings keys is impossible — which is
 * exactly why `SETTINGS_ENCRYPTION_KEY` exists and why the CLI reports which
 * key an envelope needs.
 */
export function readSettingsSecretKey(
  env: NodeJS.ProcessEnv = process.env,
): Buffer | null {
  const explicit = readKey(env.SETTINGS_ENCRYPTION_KEY);
  if (explicit !== null) return explicit;
  return readSettingsSecretKeyFromMfa(env) ?? readDevelopmentSettingsSecretKey(env);
}

/**
 * A deterministic key for non-production runs. It is *not* a security boundary
 * - a development database has no production secrets - but it keeps ciphertext
 * the only representation in tests, so a regression to plaintext would show up
 * as a failed assertion instead of passing quietly.
 */
function readDevelopmentSettingsSecretKey(env: NodeJS.ProcessEnv): Buffer | null {
  if (env.NODE_ENV === 'production') return null;
  return createHash('sha256')
    .update('helpdesk-settings-envelope-development-key:v1', 'utf8')
    .digest();
}

export function readPreviousSettingsSecretKey(
  env: NodeJS.ProcessEnv = process.env,
): Buffer | null {
  return readKey(env.SETTINGS_ENCRYPTION_KEY_PREVIOUS);
}

function readSettingsSecretKeyFromMfa(env: NodeJS.ProcessEnv): Buffer | null {
  const master = readMfaEncryptionKey(env.MFA_ENCRYPTION_KEY);
  if (master === null) return null;
  return Buffer.from(
    hkdfSync('sha256', master, Buffer.alloc(0), settingsSecretKdfLabel, 32),
  );
}

/**
 * Every key a stored envelope may have been written with, in the order they are
 * tried: current, previous, then the MFA-derived one (which is also the current
 * key whenever no explicit key is configured). Duplicates are dropped so a
 * rotation back and forth does not decrypt the same failed attempt twice.
 */
export function readSettingsSecretDecryptionKeys(
  env: NodeJS.ProcessEnv = process.env,
): readonly Buffer[] {
  const candidates = [
    readSettingsSecretKey(env),
    readPreviousSettingsSecretKey(env),
    readSettingsSecretKeyFromMfa(env),
  ];
  const keys: Buffer[] = [];
  for (const key of candidates) {
    if (key === null) continue;
    if (keys.some((existing) => existing.equals(key))) continue;
    keys.push(key);
  }
  return keys;
}

export function isEncryptedSettingSecret(value: unknown): value is string {
  return (
    typeof value === 'string' && value.startsWith(settingsSecretEnvelopePrefix)
  );
}

export function encryptSettingSecret(plain: string, key: Buffer | null): string {
  if (key === null) throw new SettingsSecretKeyMissingError();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plain, 'utf8'),
    cipher.final(),
  ]);
  // A stored value is self-describing: the `enc:v1:` prefix is what tells a
  // reader that this string is an envelope and not a legacy plaintext secret.
  return [
    'enc',
    'v1',
    iv.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    encrypted.toString('base64'),
  ].join(':');
}

/**
 * Opens an envelope with the first key that authenticates it. GCM makes the
 * wrong key a hard failure, so this never returns garbage: an envelope that no
 * configured key opens is a configuration error and is thrown as one.
 */
export function decryptSettingSecret(
  stored: string,
  keys: readonly Buffer[],
): string {
  if (keys.length === 0) throw new SettingsSecretKeyMissingError();
  const parts = stored.split(':');
  if (
    parts.length !== 5 ||
    parts[0] !== 'enc' ||
    parts[1] !== 'v1' ||
    !parts[2] ||
    !parts[3]
  ) {
    throw new SettingsSecretFormatError('expected enc:v1:<iv>:<tag>:<data>');
  }
  const [, , iv, tag, data] = parts;
  let lastError: unknown;
  for (const key of keys) {
    try {
      const decipher = createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(iv, 'base64'),
      );
      decipher.setAuthTag(Buffer.from(tag, 'base64'));
      return Buffer.concat([
        decipher.update(Buffer.from(data ?? '', 'base64')),
        decipher.final(),
      ]).toString('utf8');
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new SettingsSecretFormatError('no configured key opened the envelope');
}

/** True when the row does not open with the current key (rotation is pending). */
export function needsSettingsSecretRekey(
  stored: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const current = readSettingsSecretKey(env);
  if (current === null) return false;
  try {
    decryptSettingSecret(stored, [current]);
    return false;
  } catch {
    return true;
  }
}
