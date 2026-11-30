import {
  auditCursorMaxLength,
  auditCursorPattern,
  auditLogErrorCodes,
} from './audit-log.constants';
import { encodeAuditCursor } from './audit-cursor';
import {
  decodeSecurityJournalCursor,
  encodeSecurityJournalCursor,
  securityJournalFilterFingerprint,
} from './security-journal-cursor';

/*
  W2.52 (`BA-security-08`): the journal's page token.

  Three properties, each with its own negative case, because "it is opaque" was never the issue —
  the issue was that nothing stopped a client from choosing what the token said:

    1. **bounded** — the token fits `auditCursorMaxLength` and the base64url alphabet the DTO accepts;
    2. **tamper-evident** — the row id and the filter fingerprint are inside the HMAC, so changing
       either one invalidates the token instead of moving the page;
    3. **filter-bound** — a token issued for one filter is refused for another, so a cursor can never
       be replayed to page a different result set.

  Every rejection is the same `AUDIT_INVALID_CURSOR`; a client learns that a token is unusable, never
  *why*.
*/

const secret = 'journal-cursor-signing-secret-0123456789';
const otherSecret = 'a-completely-different-signing-secret-9876543210';
const noFilter = { action: null, userId: null };

describe('security journal cursor', () => {
  it('round-trips the row id for the filter it was issued for', () => {
    const cursor = encodeSecurityJournalCursor(
      { id: 'clw251row0000000000000001', action: 'auth.login_failed', userId: null },
      secret,
    );

    expect(
      decodeSecurityJournalCursor(cursor, { action: 'auth.login_failed', userId: null }, secret),
    ).toBe('clw251row0000000000000001');
    // No cursor is still a valid first page.
    expect(decodeSecurityJournalCursor(null, noFilter, secret)).toBeNull();
  });

  it('stays inside the alphabet and the length the transport accepts', () => {
    const cursor = encodeSecurityJournalCursor({ id: 'clw251row0000000000000002', ...noFilter }, secret);

    expect(cursor.length).toBeLessThanOrEqual(auditCursorMaxLength);
    expect(auditCursorPattern.test(cursor)).toBe(true);
  });

  it('refuses a cursor that belongs to another filter', () => {
    const cursor = encodeSecurityJournalCursor({ id: 'clw251row0000000000000003', ...noFilter }, secret);

    // Same token, different query: the fingerprint no longer matches.
    expect(() =>
      decodeSecurityJournalCursor(cursor, { action: 'auth.login_failed', userId: null }, secret),
    ).toThrow(expect.objectContaining({ code: auditLogErrorCodes.invalidCursor }));
    expect(() =>
      decodeSecurityJournalCursor(
        cursor,
        { action: null, userId: 'clw251user00000000000001' },
        secret,
      ),
    ).toThrow(expect.objectContaining({ code: auditLogErrorCodes.invalidCursor }));
  });

  it('refuses a token whose row id was swapped', () => {
    const cursor = encodeSecurityJournalCursor({ id: 'clw251row0000000000000004', ...noFilter }, secret);
    const envelope = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    const tampered = Buffer.from(
      JSON.stringify({ ...envelope, id: 'clw251row0000000000000005' }),
      'utf8',
    ).toString('base64url');

    expect(() => decodeSecurityJournalCursor(tampered, noFilter, secret)).toThrow(
      expect.objectContaining({ code: auditLogErrorCodes.invalidCursor }),
    );
  });

  it('refuses a well-formed token signed with another key', () => {
    const cursor = encodeSecurityJournalCursor({ id: 'clw251row0000000000000006', ...noFilter }, otherSecret);

    expect(() => decodeSecurityJournalCursor(cursor, noFilter, secret)).toThrow(
      expect.objectContaining({ code: auditLogErrorCodes.invalidCursor }),
    );
    // Rotation is a real key, not a broken token: the same token is valid for the key that made it.
    expect(decodeSecurityJournalCursor(cursor, noFilter, otherSecret)).toBe(
      'clw251row0000000000000006',
    );
  });

  it('refuses the previous unsigned envelope instead of reinterpreting it', () => {
    // `encodeAuditCursor` is the old, unsigned format the OU-scoped list still uses.
    const legacy = encodeAuditCursor('clw251row0000000000000007');

    expect(() => decodeSecurityJournalCursor(legacy, noFilter, secret)).toThrow(
      expect.objectContaining({ code: auditLogErrorCodes.invalidCursor }),
    );
  });

  it('refuses oversized, empty and malformed tokens', () => {
    for (const cursor of ['a'.repeat(auditCursorMaxLength + 1), '', 'not base64url!', 'e30']) {
      expect(() => decodeSecurityJournalCursor(cursor, noFilter, secret)).toThrow(
        expect.objectContaining({ code: auditLogErrorCodes.invalidCursor }),
      );
    }
  });

  it('fingerprints the filter, not the caller', () => {
    expect(securityJournalFilterFingerprint(noFilter)).toBe(
      securityJournalFilterFingerprint({ action: null, userId: null }),
    );
    expect(securityJournalFilterFingerprint({ action: 'auth.login_failed', userId: null })).not.toBe(
      securityJournalFilterFingerprint({ action: 'auth.mfa_enrolled', userId: null }),
    );
    // 16 hex characters: short enough for the envelope, wide enough to not collide by accident.
    expect(securityJournalFilterFingerprint(noFilter)).toMatch(/^[0-9a-f]{16}$/);
  });
});
