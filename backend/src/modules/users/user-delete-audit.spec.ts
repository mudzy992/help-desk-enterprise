import { createHmac } from 'node:crypto';
import {
  deletedSubjectFingerprint,
  unkeyedSubjectFingerprint,
  userDeletedAuditMetadata,
  userDeletedFingerprintScheme,
  userDeletedRetentionContract,
} from './user-delete-audit';

/*
 * W2.47 (`BA-users-09`). The deletion entry must stay forensically useful without ever holding a
 * direct identifier — the audit chain is append-only and its hash covers the metadata, so a value
 * that lands there cannot be taken back.
 */
describe('userDeletedAuditMetadata', () => {
  const key = Buffer.alloc(32, 9);

  it('never carries the e-mail or the display name of the deleted account', () => {
    const metadata = userDeletedAuditMetadata({
      userId: 'ckuser0000000000000000001',
      email: 'Agent.One@Example.com',
      isActive: true,
      isLocalOnly: false,
      organizationalUnitId: 'ou-1',
      key,
    });
    const serialized = JSON.stringify(metadata).toLowerCase();
    expect(serialized).not.toContain('agent.one');
    expect(serialized).not.toContain('example.com');
    expect(serialized).not.toContain('agent');
    expect(Object.keys(metadata)).toEqual(['before', 'subject', 'retention']);
    expect(Object.keys(metadata.before).sort()).toEqual([
      'isActive',
      'isLocalOnly',
      'organizationalUnitId',
    ]);
  });

  it('records the subject as a keyed fingerprint in the erasure tombstone form', () => {
    const metadata = userDeletedAuditMetadata({
      userId: 'ckuser0000000000000000001',
      email: 'Agent.One@Example.com',
      isActive: true,
      isLocalOnly: false,
      organizationalUnitId: 'ou-1',
      key,
    });
    // Same expression the privacy module writes as an e-mail tombstone: HMAC(key, 'email:<lower>').
    const tombstone = createHmac('sha256', key)
      .update('email:agent.one@example.com')
      .digest('hex');
    expect(metadata.subject).toEqual({
      fingerprint: tombstone,
      scheme: userDeletedFingerprintScheme,
    });
    expect(deletedSubjectFingerprint('agent.one@example.com', key)).toBe(tombstone);
    // Normalisation is part of the contract: the same person is the same fingerprint.
    expect(deletedSubjectFingerprint('  AGENT.ONE@example.com ', key)).toBe(tombstone);
  });

  it('is stable for one person and different for another, and changes with the key', () => {
    const first = deletedSubjectFingerprint('ana@example.com', key);
    const again = deletedSubjectFingerprint('ana@example.com', key);
    const other = deletedSubjectFingerprint('amra@example.com', key);
    const rotated = deletedSubjectFingerprint('ana@example.com', Buffer.alloc(32, 4));
    expect(first).not.toBeNull();
    expect(again).toBe(first);
    expect(other).not.toBe(first);
    expect(rotated).not.toBe(first);
  });

  it('carries the retention contract the audit reader and the docs quote', () => {
    const metadata = userDeletedAuditMetadata({
      userId: 'ckuser0000000000000000001',
      email: 'ana@example.com',
      isActive: false,
      isLocalOnly: true,
      organizationalUnitId: null,
      key,
    });
    expect(metadata.retention).toEqual(userDeletedRetentionContract);
    expect(metadata.retention).toEqual({
      category: 'audit',
      directIdentifiers: 'excluded',
      legalBasis: 'zzlp-6-1-c-account-administration',
      redaction: 'privacy_erasure',
    });
    expect(metadata.before).toEqual({
      isActive: false,
      isLocalOnly: true,
      organizationalUnitId: null,
    });
  });

  it('falls back to an unkeyed user-id digest instead of plaintext when no key exists', () => {
    const metadata = userDeletedAuditMetadata({
      userId: 'ckuser0000000000000000001',
      email: 'ana@example.com',
      isActive: true,
      isLocalOnly: false,
      organizationalUnitId: null,
      key: null,
    });
    expect(metadata.subject.fingerprint).toBe(unkeyedSubjectFingerprint('ckuser0000000000000000001'));
    expect(metadata.subject.scheme).toBe('sha256:user-id');
    expect(JSON.stringify(metadata)).not.toContain('ana@example.com');
    expect(deletedSubjectFingerprint('ana@example.com', null)).toBeNull();
  });

  it('produces metadata the audit policy accepts under the v2 allowlist', async () => {
    const { prepareAuditEntry } = await import('../audit-log/audit-event-policy');
    const metadata = userDeletedAuditMetadata({
      userId: 'ckuser0000000000000000001',
      email: 'ana@example.com',
      isActive: true,
      isLocalOnly: false,
      organizationalUnitId: 'ou-1',
      key,
    });
    const prepared = prepareAuditEntry({
      action: 'user.deleted',
      entityType: 'user',
      entityId: 'ckuser0000000000000000001',
      actorUserId: 'ckuser0000000000000000002',
      requestId: null,
      organizationalUnitId: 'ou-1',
      metadata: metadata as never,
    });
    expect(prepared.actionSchemaVersion).toBe(2);
    // Sanitizer leaves the fingerprint alone: it is a pseudonym, not an identifier key.
    expect(prepared.metadata).toEqual(metadata);
  });
});
