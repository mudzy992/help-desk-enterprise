import { createHash } from 'node:crypto';
import { test, expect } from '@playwright/test';
import {
  requireE2ETargetAttestation,
  validateE2ETargetAttestation,
} from '../helpers/e2e-target-attestation';

const targetId = 'e2e-staging-20261029';
const databaseFingerprint = createHash('sha256')
  .update('db.example.test:5432/helpdesk_e2e')
  .digest('hex')
  .slice(0, 12);
const attestation = {
  disposable: true,
  targetId,
  environment: 'staging',
  databaseFingerprint,
  databaseName: 'helpdesk_e2e',
};

const expected = {
  targetId,
  databaseFingerprint,
  databaseUrl: 'postgresql://runner:secret@db.example.test:5432/helpdesk_e2e?sslmode=require',
};

test('accepts the attested non-production target pinned by CI and matching direct DB URL', () => {
  expect(validateE2ETargetAttestation(attestation, expected)).toEqual(attestation);
});

test('refuses missing or mismatched target pins and any production/unmarked response', () => {
  expect(() => validateE2ETargetAttestation(attestation, { ...expected, targetId: undefined })).toThrow('E2E_TARGET_ID_REQUIRED');
  expect(() => validateE2ETargetAttestation(attestation, { ...expected, targetId: 'e2e-other-123456' })).toThrow('E2E_TARGET_ID_MISMATCH');
  expect(() => validateE2ETargetAttestation(attestation, { ...expected, databaseFingerprint: '000000000000' })).toThrow('E2E_TARGET_DATABASE_FINGERPRINT_MISMATCH');
  expect(() => validateE2ETargetAttestation({ ...attestation, environment: 'production' }, expected)).toThrow('E2E_TARGET_ATTESTATION_INVALID');
  expect(() => validateE2ETargetAttestation({ ...attestation, disposable: false }, expected)).toThrow('E2E_TARGET_ATTESTATION_INVALID');
});

test('requires the direct DB fingerprint to match and only permits the declared SSH tunnel exception', () => {
  expect(() => validateE2ETargetAttestation(attestation, {
    ...expected,
    databaseUrl: 'postgresql://runner:secret@other.example.test:5432/helpdesk_e2e',
  })).toThrow('E2E_DATABASE_TARGET_MISMATCH');
  expect(() => validateE2ETargetAttestation(attestation, {
    ...expected,
    databaseUrl: 'postgresql://runner:secret@127.0.0.1:15432/helpdesk_e2e',
  })).toThrow('E2E_DATABASE_TARGET_MISMATCH');
  expect(() => validateE2ETargetAttestation(attestation, {
    ...expected,
    databaseUrl: 'postgresql://runner:secret@127.0.0.1:15432/helpdesk_e2e',
    sshTunnelHost: 'e2e-host.example.test',
  })).toThrow('E2E_DATABASE_TARGET_MISMATCH');
  expect(validateE2ETargetAttestation(attestation, {
    ...expected,
    databaseUrl: 'postgresql://runner:secret@127.0.0.1:15432/helpdesk_e2e',
    sshTunnelHost: 'e2e-host.example.test',
    sshTunnelAttested: true,
    attestedDatabaseName: 'helpdesk_e2e',
  })).toEqual(attestation);
  expect(() => validateE2ETargetAttestation(attestation, {
    ...expected,
    databaseUrl: 'postgresql://runner:secret@127.0.0.1:15432/helpdesk_e2e',
    sshTunnelHost: 'e2e-host.example.test',
    sshTunnelAttested: true,
    attestedDatabaseName: 'another_database',
  })).toThrow('E2E_DATABASE_TARGET_MISMATCH');
});

test('fetches the positive-only endpoint and fails closed on a 404', async () => {
  const result = await requireE2ETargetAttestation({
    apiUrl: 'https://e2e.example.test/api',
    expectedTargetId: targetId,
    expectedDatabaseFingerprint: databaseFingerprint,
    fetcher: async (input) => {
      expect(input).toBe('https://e2e.example.test/api/health/e2e-target');
      return new Response(JSON.stringify(attestation), { status: 200 });
    },
  });
  expect(result.targetId).toBe(targetId);

  await expect(requireE2ETargetAttestation({
    apiUrl: 'https://e2e.example.test',
    expectedTargetId: targetId,
    expectedDatabaseFingerprint: databaseFingerprint,
    fetcher: async () => new Response(JSON.stringify({ status: 'unavailable' }), { status: 404 }),
  })).rejects.toThrow('E2E_TARGET_ATTESTATION_UNAVAILABLE:404');
});
