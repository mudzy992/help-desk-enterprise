import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  auditCursorMaxLength,
  auditCursorPattern,
  auditLogErrorCodes,
} from './audit-log.constants';
import { assertOpaqueAuditId } from './audit-cursor';
import { AuditLogError } from './audit-log.error';

/*
  W2.52 (`BA-security-08`): the security journal's page token is **signed and filter-bound**.

  The previous token was an unsigned base64url envelope around a row id: opaque, bounded, but
  forgeable — a client could rename the id and ask for "the page after row X" of any query it could
  already run, and nothing tied a token to the filter that produced it. Both halves are cheap to fix
  with the install's existing JWT signing secret (no new secret, no new store):

    * `f` — a fingerprint of `(action, userId)`; a token issued for one filter is refused for another;
    * `s` — HMAC-SHA256 over `v|id|f`, compared in constant time.

  Every rejection is the same `AUDIT_INVALID_CURSOR`: the client learns "not usable", never why.
*/

/** The filter set a cursor belongs to. `null` and the empty string mean the same thing. */
export type SecurityJournalFilter = Readonly<{
  action: string | null;
  userId: string | null;
}>;

export const securityJournalCursorVersion = 2;

type SecurityJournalCursorEnvelope = Readonly<{
  /** Version, so an older token is refused instead of reinterpreted. */
  v: typeof securityJournalCursorVersion;
  /** The row the next page starts after. */
  id: string;
  /** Fingerprint of the filter the cursor was issued for. */
  f: string;
  /** HMAC over `v|id|f`; the cursor is tamper-evident, not just opaque. */
  s: string;
}>;

export function securityJournalFilterFingerprint(filter: SecurityJournalFilter): string {
  return createHash('sha256')
    .update(`${filter.action ?? ''}\u0000${filter.userId ?? ''}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

/**
 * Signs a page token. The signature covers the version, the row id **and** the filter fingerprint,
 * so neither the id nor the filter can be swapped by the client without the token becoming invalid.
 */
export function encodeSecurityJournalCursor(
  input: SecurityJournalFilter & { readonly id: string },
  signingSecret: string,
): string {
  assertOpaqueAuditId(input.id);
  const envelope: SecurityJournalCursorEnvelope = {
    v: securityJournalCursorVersion,
    id: input.id,
    f: securityJournalFilterFingerprint(input),
    s: '',
  };
  const signed: SecurityJournalCursorEnvelope = {
    ...envelope,
    s: signature(envelope, signingSecret),
  };
  return Buffer.from(JSON.stringify(signed), 'utf8').toString('base64url');
}

/**
 * Verifies a page token and returns the row id to continue after.
 *
 * Every rejection is the same `AUDIT_INVALID_CURSOR`: a client learns "this token is not usable",
 * never *why* (wrong signature, other filter, out of bounds). The service calls this **before** the
 * repository, so a forged cursor costs no database work.
 */
export function decodeSecurityJournalCursor(
  cursor: string | null,
  filter: SecurityJournalFilter,
  signingSecret: string,
): string | null {
  if (cursor === null) return null;
  try {
    if (
      cursor.length === 0 ||
      cursor.length > auditCursorMaxLength ||
      !auditCursorPattern.test(cursor)
    ) {
      invalid();
    }
    const decoded = Buffer.from(cursor, 'base64url');
    if (decoded.length > auditCursorMaxLength || decoded.toString('base64url') !== cursor) invalid();
    const value: unknown = JSON.parse(decoded.toString('utf8'));
    if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid();
    const record = value as Record<string, unknown>;
    if (Object.keys(record).sort().join(',') !== 'f,id,s,v') invalid();
    if (record.v !== securityJournalCursorVersion) invalid();
    const id = record.id;
    const fingerprint = record.f;
    const provided = record.s;
    if (typeof id !== 'string' || typeof fingerprint !== 'string' || typeof provided !== 'string') {
      invalid();
    }
    assertOpaqueAuditId(id);
    // Bound to the query that issued it: a cursor for another filter starts nowhere else.
    if (fingerprint !== securityJournalFilterFingerprint(filter)) invalid();
    const expected = signature(
      { v: securityJournalCursorVersion, id, f: fingerprint, s: '' },
      signingSecret,
    );
    if (!sameSignature(expected, provided)) invalid();
    return id;
  } catch (error) {
    if (error instanceof AuditLogError) throw error;
    invalid();
  }
}

function signature(envelope: SecurityJournalCursorEnvelope, signingSecret: string): string {
  return createHmac('sha256', signingSecret)
    .update(`${envelope.v}|${envelope.id}|${envelope.f}|journal-cursor`, 'utf8')
    .digest('base64url');
}

function sameSignature(expected: string, provided: string): boolean {
  const expectedBytes = Buffer.from(expected, 'utf8');
  const providedBytes = Buffer.from(provided, 'utf8');
  return (
    expectedBytes.length === providedBytes.length && timingSafeEqual(expectedBytes, providedBytes)
  );
}

function invalid(): never {
  throw new AuditLogError(auditLogErrorCodes.invalidCursor);
}
