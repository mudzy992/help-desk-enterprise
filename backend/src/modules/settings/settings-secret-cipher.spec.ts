import { createHash, randomBytes } from 'node:crypto';
import {
  SettingsSecretKeyMissingError,
  decryptSettingSecret,
  encryptSettingSecret,
  isEncryptedSettingSecret,
  needsSettingsSecretRekey,
  readPreviousSettingsSecretKey,
  readSettingsSecretDecryptionKeys,
  readSettingsSecretKey,
} from './settings-secret-cipher';

const explicitKey = randomBytes(32);
const otherKey = randomBytes(32);
const mfaKey = randomBytes(32);

function environment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    SETTINGS_ENCRYPTION_KEY: explicitKey.toString('base64'),
    ...overrides,
  };
}

describe('settings secret cipher (W3.24, BA-settings-01)', () => {
  it('round-trips a secret and never stores it in clear', () => {
    const envelope = encryptSettingSecret('s3cr3t-value', explicitKey);
    expect(isEncryptedSettingSecret(envelope)).toBe(true);
    expect(envelope.startsWith('enc:v1:')).toBe(true);
    expect(envelope).not.toContain('s3cr3t-value');
    expect(envelope.split(':')).toHaveLength(5);
    expect(decryptSettingSecret(envelope, [explicitKey])).toBe('s3cr3t-value');
  });

  it('uses a fresh IV per write, so two identical secrets do not look alike', () => {
    const first = encryptSettingSecret('same', explicitKey);
    const second = encryptSettingSecret('same', explicitKey);
    expect(second).not.toEqual(first);
  });

  it('round-trips an empty string and unicode', () => {
    expect(decryptSettingSecret(encryptSettingSecret('', explicitKey), [explicitKey])).toBe('');
    const unicode = 'šifra-čšž-🔐';
    expect(decryptSettingSecret(encryptSettingSecret(unicode, explicitKey), [explicitKey])).toBe(
      unicode,
    );
  });

  it('refuses a tampered envelope (GCM authentication, not just decryption)', () => {
    const envelope = encryptSettingSecret('tamper-me', explicitKey);
    const parts = envelope.split(':');
    const body = Buffer.from(parts[4]!, 'base64');
    body[0] = (body[0]! + 1) % 256;
    parts[4] = body.toString('base64');
    expect(() => decryptSettingSecret(parts.join(':'), [explicitKey])).toThrow();
  });

  it('refuses an envelope written with another key instead of returning garbage', () => {
    const envelope = encryptSettingSecret('foreign', otherKey);
    expect(() => decryptSettingSecret(envelope, [explicitKey])).toThrow();
    // The rotation list is what makes the same envelope open again.
    expect(decryptSettingSecret(envelope, [explicitKey, otherKey])).toBe('foreign');
  });

  it('rejects a value that is not an envelope', () => {
    expect(() => decryptSettingSecret('v1:aa:bb:cc', [explicitKey])).toThrow(
      /Unsupported settings secret envelope/,
    );
  });

  it('prefers the explicit key over the MFA-derived one', () => {
    const env = environment({ MFA_ENCRYPTION_KEY: mfaKey.toString('base64') });
    expect(readSettingsSecretKey(env)?.equals(explicitKey)).toBe(true);
  });

  it('derives a key from MFA_ENCRYPTION_KEY when nothing is pinned', () => {
    const env = environment({
      SETTINGS_ENCRYPTION_KEY: undefined,
      MFA_ENCRYPTION_KEY: mfaKey.toString('base64'),
    });
    const derived = readSettingsSecretKey(env);
    expect(derived).not.toBeNull();
    expect(derived).toHaveLength(32);
    // Deterministic: the same MFA key yields the same settings key on every boot.
    expect(readSettingsSecretKey({ ...env })?.equals(derived!)).toBe(true);
    // Product-keyed: the raw MFA key is not used directly.
    expect(derived!.equals(mfaKey)).toBe(false);
  });

  it('has no key in production when neither variable is usable', () => {
    const env = { NODE_ENV: 'production' } as NodeJS.ProcessEnv;
    expect(readSettingsSecretKey(env)).toBeNull();
    expect(readSettingsSecretDecryptionKeys(env)).toEqual([]);
    expect(() => encryptSettingSecret('x', readSettingsSecretKey(env))).toThrow(
      SettingsSecretKeyMissingError,
    );
  });

  it('falls back to a development key outside production so tests still encrypt', () => {
    const env = { NODE_ENV: 'test' } as NodeJS.ProcessEnv;
    const key = readSettingsSecretKey(env);
    expect(key).toHaveLength(32);
    expect(key!.equals(createHash('sha256').update('helpdesk-settings-envelope-development-key:v1').digest())).toBe(true);
    const envelope = encryptSettingSecret('dev-secret', key);
    expect(decryptSettingSecret(envelope, readSettingsSecretDecryptionKeys(env))).toBe('dev-secret');
  });

  it('opens a pinned explicit key written as base64:<bytes>', () => {
    const pinned = { SETTINGS_ENCRYPTION_KEY: `base64:${explicitKey.toString('base64')}` };
    expect(readSettingsSecretKey(pinned)?.equals(explicitKey)).toBe(true);
  });

  it('ignores a key that is not exactly 32 bytes', () => {
    const short = { NODE_ENV: 'test', SETTINGS_ENCRYPTION_KEY: Buffer.alloc(16).toString('base64') };
    expect(readSettingsSecretKey(short)).not.toBeNull(); // dev fallback, not the short key
    expect(readSettingsSecretKey(short)!.equals(Buffer.alloc(16))).toBe(false);
  });

  it('reports rotation: an envelope under the previous key needs a rekey', () => {
    const env = {
      NODE_ENV: 'test',
      SETTINGS_ENCRYPTION_KEY: explicitKey.toString('base64'),
      SETTINGS_ENCRYPTION_KEY_PREVIOUS: otherKey.toString('base64'),
    } as NodeJS.ProcessEnv;
    expect(readPreviousSettingsSecretKey(env)?.equals(otherKey)).toBe(true);
    const old = encryptSettingSecret('rotate-me', otherKey);
    const fresh = encryptSettingSecret('already-current', explicitKey);
    expect(needsSettingsSecretRekey(old, env)).toBe(true);
    expect(needsSettingsSecretRekey(fresh, env)).toBe(false);
    // Both open, current first: the application keeps working during the rotation.
    expect(decryptSettingSecret(old, readSettingsSecretDecryptionKeys(env))).toBe('rotate-me');
  });
});
