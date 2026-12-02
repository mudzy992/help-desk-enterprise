/*
  W3.20 (`BA-clog-04`): one vocabulary for "this value is a secret", shared by
  every place that persists a payload instead of a log line.

  The audit log and the change log each had their own idea of which key names are
  secret. Two lists in one product drift: a name added to one keeps leaking
  through the other, and nobody notices because both look complete. The list
  lives here now and both modules import it.

  This is a **key-name** catalogue, not a content scanner: it matches object keys
  (`password`, `apiKey`, `sessionToken`, …) case-insensitively. Content detection
  (a JWT in free text, credentials in a URL) stays in `common/logging`, because
  that one reads prose, not fields.
*/

export const redactedValue = '[REDACTED]';
export const pseudonymizedValue = '[PSEUDONYMIZED]';

/**
 * Field names whose value must never be stored, in any casing or separator
 * style. Kept deliberately broad on the secret side: a false positive costs one
 * unreadable value in an audit row, a false negative costs a leaked credential.
 */
export const secretKeyPattern =
  /(?:password|passwd|pwd|secret|token|authorization|auth[-_]?header|cookie|private[-_]?key|credential|recovery[-_]?code|api[-_]?key|apikey|access[-_]?key|session[-_]?id|signing[-_]?key|client[-_]?secret)/i;

/**
 * Direct identifiers. Stored payloads pseudonymise these only where the record
 * does not exist to name the person; callers that need the identifier keep it by
 * not being in that path (see the audit-log metadata policy).
 */
export const directIdentifierKeyPattern =
  /^(?:e-?mail|displayName|firstName|lastName|phone|phoneNumber|ip|ipAddress|address)$/i;

/**
 * Concrete field names the catalogue must catch. The pattern is the rule; this
 * list is the contract — a test asserts that every name here matches, and the
 * change-log redaction sweep iterates it instead of a private copy, so adding a
 * word in one place cannot leave the other behind.
 */
export const sensitiveKeyCatalog: readonly string[] = Object.freeze([
  'password',
  'passwd',
  'pwd',
  'secret',
  'clientSecret',
  'token',
  'accessToken',
  'refreshToken',
  'sessionToken',
  'apiKey',
  'accessKey',
  'privateKey',
  'signingKey',
  'recoveryCode',
  'credential',
  'authorization',
  'cookie',
  'sessionId',
]);

export function isSecretKey(key: string): boolean {
  return secretKeyPattern.test(key);
}

export function isDirectIdentifierKey(key: string): boolean {
  return directIdentifierKeyPattern.test(key);
}
