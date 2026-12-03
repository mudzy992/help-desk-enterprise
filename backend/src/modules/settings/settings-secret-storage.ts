import type { SettingDefinition, SettingValue } from './settings.types';
import { recordSettingsSecretDecrypt } from './settings-secret-metrics';
import {
  decryptSettingSecret,
  encryptSettingSecret,
  isEncryptedSettingSecret,
  needsSettingsSecretRekey,
  readSettingsSecretDecryptionKeys,
  readSettingsSecretKey,
} from './settings-secret-cipher';

/**
 * W3.24 (`BA-settings-01`): the one place that knows a `secret` row is
 * ciphertext. Everything above it — validation, change-log diffs, internal
 * loaders, the registry listing — keeps working with plaintext, and no caller
 * has to remember which representation it is holding.
 *
 * Two rules, both enforced here:
 *
 * - **write**: a non-empty secret is encrypted before it reaches `AppSetting`;
 *   an installation with no key at all fails the write (`SettingsSecretKeyMissingError`)
 *   instead of falling back to plaintext;
 * - **read**: an envelope is decrypted; anything else is a legacy plaintext row
 *   from before this package and is returned as-is, so the upgrade needs no
 *   downtime and the next write (or `secrets.js reencrypt-settings --apply`)
 *   converts it.
 */
export function toStoredSettingValue(
  definition: SettingDefinition,
  value: SettingValue,
  env: NodeJS.ProcessEnv = process.env,
): SettingValue {
  if (definition.visibility !== 'secret') return value;
  if (typeof value !== 'string') return value;
  // An empty secret carries nothing worth encrypting, and encrypting it would
  // make "switched off" indistinguishable from "no key configured".
  if (value.length === 0) return value;
  return encryptSettingSecret(value, readSettingsSecretKey(env));
}

export function readStoredSettingValue(
  definition: SettingDefinition,
  stored: unknown,
  env: NodeJS.ProcessEnv = process.env,
): unknown {
  if (definition.visibility !== 'secret') return stored;
  if (!isEncryptedSettingSecret(stored)) return stored;
  try {
    const plain = decryptSettingSecret(
      stored,
      readSettingsSecretDecryptionKeys(env),
    );
    recordSettingsSecretDecrypt('ok');
    return plain;
  } catch (error) {
    // The counter is the alertable signal; the caller still gets the error, never
    // an empty string - an empty secret would look like "switched off".
    recordSettingsSecretDecrypt('failed');
    throw error;
  }
}

/**
 * True when the row still holds plaintext (written before W3.24) or an envelope
 * that only opens with a non-current key - the two cases the rotation CLI
 * converts. Non-secret rows are never candidates.
 */
export function needsSecretRekey(
  definition: SettingDefinition,
  stored: unknown,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (definition.visibility !== 'secret') return false;
  if (typeof stored !== 'string' || stored.length === 0) return false;
  if (!isEncryptedSettingSecret(stored)) return true;
  return needsSettingsSecretRekey(stored, env);
}
