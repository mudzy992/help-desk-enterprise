import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateRuntimeEnvironment } from './validate-runtime-environment';

const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const productionEnvironment = {
  NODE_ENV: 'production', DEPLOYMENT_ENV: 'production',
  DATABASE_URL: 'postgresql://app:password@db:5432/helpdesk?sslmode=verify-full',
  DATABASE_CA_CERT: '-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----',
  REDIS_HOST: 'redis.internal', REDIS_TLS: 'true', REDIS_CA_CERT_BASE64: Buffer.from('ca').toString('base64'),
  REDIS_SERVERNAME: 'redis.internal', REDIS_USERNAME: 'app', REDIS_PASSWORD: 'not-logged-secret',
  MFA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  INBOUND_EMAIL_TOKEN_SECRET: 'inbound-purpose-secret', PRIVACY_TOMBSTONE_KEY: 'tombstone-purpose-secret',
  PRIVACY_EXPORT_KEY: 'export-purpose-secret', GLOBAL_HTTP_RATE_LIMIT_KEY_SECRET: `base64:${Buffer.alloc(32, 9).toString('base64')}`,
  CONFIG_PACKAGE_SIGNING_KEY: key,
};

describe('validateRuntimeEnvironment', () => {
  it('does not impose production policy in test/development', () => expect(validateRuntimeEnvironment({ NODE_ENV: 'test' })).toEqual({ NODE_ENV: 'test' }));
  it('accepts a complete production environment', () => expect(validateRuntimeEnvironment({ ...productionEnvironment })).toBeDefined());
  it.each([
    'INBOUND_EMAIL_TOKEN_SECRET',
    'PRIVACY_TOMBSTONE_KEY',
    'PRIVACY_EXPORT_KEY',
    'GLOBAL_HTTP_RATE_LIMIT_KEY_SECRET',
  ])(
    'rejects missing explicit purpose secret %s without exposing another secret', (name) => {
      const environment = { ...productionEnvironment, [name]: '' };
      expect(() => validateRuntimeEnvironment(environment)).toThrow(`${name} must be explicit`);
      try { validateRuntimeEnvironment(environment); } catch (error) { expect(String(error)).not.toContain('not-logged-secret'); }
    },
  );
  it('requires the global rate-limit HMAC key to be exactly 32 canonical base64 bytes', () => {
    const key = Buffer.alloc(32, 9).toString('base64');
    expect(() => validateRuntimeEnvironment({
      ...productionEnvironment,
      GLOBAL_HTTP_RATE_LIMIT_KEY_SECRET: 'plaintext-rate-limit-secret-with-enough-characters',
    })).toThrow('GLOBAL_HTTP_RATE_LIMIT_KEY_SECRET must be base64 for exactly 32 bytes');
    expect(() => validateRuntimeEnvironment({
      ...productionEnvironment,
      GLOBAL_HTTP_RATE_LIMIT_KEY_SECRET: `base64:${Buffer.alloc(31, 9).toString('base64')}`,
    })).toThrow('GLOBAL_HTTP_RATE_LIMIT_KEY_SECRET must be base64 for exactly 32 bytes');
    expect(() => validateRuntimeEnvironment({
      ...productionEnvironment,
      GLOBAL_HTTP_RATE_LIMIT_KEY_SECRET: `base64:${key}%`,
    })).toThrow('GLOBAL_HTTP_RATE_LIMIT_KEY_SECRET must be base64 for exactly 32 bytes');
  });
  it('rejects plaintext production Redis', () => expect(() => validateRuntimeEnvironment({ ...productionEnvironment, REDIS_TLS: 'false' })).toThrow('REDIS_TLS=true'));
  it('rejects a neutral namespace', () => expect(() => validateRuntimeEnvironment({ ...productionEnvironment, REDIS_KEY_PREFIX: 'servicedesk' })).toThrow('DEPLOYMENT_ENV'));
  it('loads a CA from a mounted secret file', () => {
    const directory = mkdtempSync(join(tmpdir(), 'redis-ca-'));
    const path = join(directory, 'ca.pem'); writeFileSync(path, 'ca');
    expect(validateRuntimeEnvironment({ ...productionEnvironment, REDIS_CA_CERT_BASE64: '', REDIS_CA_CERT_PATH: path })).toBeDefined();
    rmSync(directory, { recursive: true });
  });
});
