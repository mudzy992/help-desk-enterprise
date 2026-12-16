import { fingerprintDatabaseTarget, parseDatabaseTarget } from './database-target';
import { readE2ETargetAttestation } from './e2e-target-attestation';

const databaseUrl = 'postgresql://e2e_user:top-secret@db.e2e.internal:5432/service_desk_e2e?sslmode=verify-full';
const fingerprint = fingerprintDatabaseTarget(parseDatabaseTarget(databaseUrl));
const safeEnvironment = {
  NODE_ENV: 'production',
  DEPLOYMENT_ENV: 'staging',
  E2E_TARGET_DISPOSABLE: 'true',
  E2E_TARGET_ID: 'e2e-staging-2026-10-29',
  E2E_TARGET_DATABASE_FINGERPRINT: fingerprint,
  DATABASE_URL: databaseUrl,
};

describe('disposable E2E target attestation (W1.17, BA-xcut-25)', () => {
  it('attests only a declared non-production target whose fingerprint matches DATABASE_URL', () => {
    expect(readE2ETargetAttestation(safeEnvironment)).toEqual({
      disposable: true,
      targetId: 'e2e-staging-2026-10-29',
      environment: 'staging',
      databaseFingerprint: fingerprint,
      databaseName: 'service_desk_e2e',
    });
    const serialized = JSON.stringify(readE2ETargetAttestation(safeEnvironment));
    expect(serialized).not.toContain('top-secret');
    expect(serialized).not.toContain('e2e_user');
    expect(serialized).not.toContain('db.e2e.internal');
  });

  it.each([
    ['deployment environment is production', { ...safeEnvironment, DEPLOYMENT_ENV: 'production' }],
    ['disposable marker is absent', { ...safeEnvironment, E2E_TARGET_DISPOSABLE: 'false' }],
    ['target id is not E2E-scoped', { ...safeEnvironment, E2E_TARGET_ID: 'production' }],
    ['target fingerprint is missing', { ...safeEnvironment, E2E_TARGET_DATABASE_FINGERPRINT: '' }],
    ['target fingerprint does not match the actual URL', { ...safeEnvironment, E2E_TARGET_DATABASE_FINGERPRINT: '000000000000' }],
    ['database URL is absent', { ...safeEnvironment, DATABASE_URL: '' }],
  ])('fails closed when %s', (_name, env) => {
    expect(readE2ETargetAttestation(env)).toBeNull();
  });

  it('accepts the local SSH forward only with workflow pin, successful-tunnel marker and matching database name', () => {
    const tunnelEnvironment = {
      ...safeEnvironment,
      DATABASE_URL: 'postgresql://runner:secret@127.0.0.1:15432/service_desk_e2e',
      E2E_DATABASE_TUNNEL_ATTESTED: 'true',
      E2E_SSH_HOST: 'e2e-host.example.test',
      E2E_TARGET_DATABASE_NAME: 'service_desk_e2e',
      E2E_EXPECTED_TARGET_ID: 'e2e-staging-2026-10-29',
      E2E_EXPECTED_TARGET_FINGERPRINT: fingerprint,
    };
    expect(readE2ETargetAttestation(tunnelEnvironment)).toMatchObject({
      disposable: true,
      targetId: 'e2e-staging-2026-10-29',
      databaseFingerprint: fingerprint,
      databaseName: 'service_desk_e2e',
    });
    expect(readE2ETargetAttestation({ ...tunnelEnvironment, E2E_DATABASE_TUNNEL_ATTESTED: 'false' })).toBeNull();
    expect(readE2ETargetAttestation({ ...tunnelEnvironment, E2E_TARGET_DATABASE_NAME: 'other_db' })).toBeNull();
    expect(readE2ETargetAttestation({ ...tunnelEnvironment, E2E_EXPECTED_TARGET_ID: 'e2e-other-20261029' })).toBeNull();
  });

  it('refuses malformed connection URLs without including credential material', () => {
    expect(readE2ETargetAttestation({ ...safeEnvironment, DATABASE_URL: 'not a url' })).toBeNull();
    expect(() => parseDatabaseTarget('postgresql://user:password@host/')).toThrow('DATABASE_TARGET_URL_INCOMPLETE');
  });
});
