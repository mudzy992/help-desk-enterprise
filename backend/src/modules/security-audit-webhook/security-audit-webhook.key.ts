/*
  W3.45 (`BA-security-audit-webhook-07`): the secret was only ever "set".

  Nothing asked how strong it was, no request carried a key identity, and the
  state row did not know which key the export was using. That made two ordinary
  operations unsafe:

  - a short or guessed secret could be brute-forced offline from one captured
    body (HMAC-SHA256 over a JSON payload is a known-plaintext attack surface);
  - rotating the secret was a blind jump: the receiver either still trusted the
    old key (and the export failed until somebody updated it) or trusted the new
    one (and every batch signed in between was rejected).

  This module is the key side of the answer, kept pure so it is testable:

  - `auditWebhookKeyId` derives a **deterministic** id from the secret, so the
    receiver computes the same id from each key it holds and picks the matching
    one. Nothing has to be configured for the receiver to know which key signed
    a batch - the batch says it;
  - `assessAuditWebhookSecret` is the entropy policy: 32 characters as the floor,
    no low-entropy values (one repeated character, a small alphabet, digits only,
    a placeholder word). A 32-byte random secret written as base64url is 43
    characters, as hex 64 - both pass, and neither is guessable;
  - `generateAuditWebhookSecret` is the "generated option": 32 random bytes,
    base64url, so an operator never has to invent one (see `cli/secrets.ts`
    `webhook-secret`).

  The id is a fingerprint, not a secret: 16 hex characters of SHA-256. It is
  sent in a header, written to the state row and quoted in the audit row, and it
  cannot be used to sign or to verify anything without the secret itself.
*/

import { createHash, randomBytes } from 'node:crypto';

/** Length floor for the HMAC secret; 32 random bytes is the intended value. */
export const securityAuditWebhookMinimumSecretLength = 32;

/** 32 random bytes in base64url - 43 characters, ~256 bits of entropy. */
export function generateAuditWebhookSecret(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * A short, stable identity for a secret: the receiver derives the same value
 * from every key it holds and verifies with the one that matches.
 */
export function auditWebhookKeyId(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 16);
}

/** Placeholder values an operator may paste into a secret field. */
const placeholderFragments = [
  'changeme',
  'change-me',
  'secret',
  'password',
  'example',
  'placeholder',
  'webhook',
  'helpdesk',
  'todo',
  '123456',
] as const;

export type AuditWebhookSecretVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/**
 * The entropy policy. Deliberately mechanical instead of statistical: an
 * operator reading the error message must know exactly what to change, and the
 * generated option must always pass.
 */
export function assessAuditWebhookSecret(secret: string): AuditWebhookSecretVerdict {
  if (secret.length < securityAuditWebhookMinimumSecretLength) {
    return {
      ok: false,
      reason: `Webhook secret must be at least ${securityAuditWebhookMinimumSecretLength} characters (32 random bytes, e.g. from \`OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh secrets webhook-secret\`)`,
    };
  }
  // Digits first: a numeric PIN is a distinct mistake from a pasted placeholder,
  // and the message should say which one it is.
  if (/^\d+$/u.test(secret)) {
    return { ok: false, reason: 'Webhook secret must not be digits only' };
  }
  const lower = secret.toLowerCase();
  if (placeholderFragments.some((fragment) => lower.includes(fragment))) {
    return { ok: false, reason: 'Webhook secret must not contain a placeholder word' };
  }
  const distinct = new Set(secret).size;
  if (distinct < 12) {
    return {
      ok: false,
      reason: 'Webhook secret uses too few distinct characters to be random',
    };
  }
  return { ok: true };
}
