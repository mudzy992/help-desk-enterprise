import {
  isDirectIdentifierKey,
  isSecretKey,
  redactedValue,
  sensitiveKeyCatalog,
} from './sensitive-value-policy';

/*
  W3.20 (`BA-clog-04`): the catalogue is shared by the audit log and the change
  log. This spec is the contract between the pattern and the names — a new word
  that does not match, or a pattern that stops matching an old one, fails here
  instead of silently leaking in one of the two writers.
*/
describe('sensitive value policy', () => {
  it.each(sensitiveKeyCatalog)('recognises %s as a secret key', (key) => {
    expect(isSecretKey(key)).toBe(true);
  });

  it('recognises separator and casing variants of the same word', () => {
    for (const key of [
      'api_key',
      'API-KEY',
      'ApiKey',
      'private_key',
      'PrivateKey',
      'authHeader',
      'auth_header',
      'client_secret',
      'recovery_code',
      'session_id',
      'access_key',
      'signing_key',
    ]) {
      expect(isSecretKey(key)).toBe(true);
    }
  });

  it('does not turn ordinary fields into secrets', () => {
    for (const key of [
      'title',
      'description',
      'status',
      'value',
      'key',
      'visibility',
      'groupId',
      'reason',
      'createdAt',
    ]) {
      expect(isSecretKey(key)).toBe(false);
    }
  });

  it('accepts over-matching an ambiguous name rather than risking a leak', () => {
    // `tokenCount` is a number, not a credential — but the pattern cannot know
    // that, and a hidden counter costs less than a leaked token. This is the
    // documented direction of the trade-off, not an accident.
    expect(isSecretKey('tokenCount')).toBe(true);
  });

  it('keeps the direct-identifier catalogue narrow', () => {
    expect(isDirectIdentifierKey('email')).toBe(true);
    expect(isDirectIdentifierKey('displayName')).toBe(true);
    expect(isDirectIdentifierKey('title')).toBe(false);
  });

  it('uses one marker for redacted values', () => {
    expect(redactedValue).toBe('[REDACTED]');
  });
});
