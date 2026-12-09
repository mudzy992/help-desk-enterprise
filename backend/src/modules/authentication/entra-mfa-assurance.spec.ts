import { readFederatedMfaAssurance } from './entra-mfa-assurance';

/**
 * W3.50 (`BA-privacy-07`): the privacy identity fallback accepts a fresh SSO
 * session only when the verified token states that a second factor was used.
 * These are the claim shapes that statement can arrive in — and the ones that
 * must not be mistaken for it.
 */
describe('readFederatedMfaAssurance', () => {
  it('reads the method list Microsoft writes after a second factor', () => {
    expect(readFederatedMfaAssurance({ amr: ['pwd', 'mfa'] })).toBe('mfa');
    expect(readFederatedMfaAssurance({ amr: ['mfa'] })).toBe('mfa');
    expect(readFederatedMfaAssurance({ amr: ['pwd', 'MFA'] })).toBe('mfa');
  });

  it('reads the single-string form older libraries emit', () => {
    expect(readFederatedMfaAssurance({ amr: 'mfa' })).toBe('mfa');
    expect(readFederatedMfaAssurance({ amr: ' mfa ' })).toBe('mfa');
  });

  it('reads an assurance class that names MFA', () => {
    expect(readFederatedMfaAssurance({ acr: 'mfa' })).toBe('mfa');
    expect(readFederatedMfaAssurance({ acr: 'urn:example:assurance:mfa' })).toBe('mfa');
  });

  it('treats a password-only sign-in as no second factor', () => {
    expect(readFederatedMfaAssurance({ amr: ['pwd'] })).toBe('none');
    expect(readFederatedMfaAssurance({ amr: 'pwd', acr: 'urn:example:assurance:loa1' })).toBe(
      'none',
    );
  });

  it('treats a missing or unreadable claim as no second factor', () => {
    expect(readFederatedMfaAssurance({})).toBe('none');
    expect(readFederatedMfaAssurance({ amr: null, acr: null })).toBe('none');
    expect(readFederatedMfaAssurance({ amr: [1, true, null], acr: 42 })).toBe('none');
    expect(readFederatedMfaAssurance({ amr: ['mfaa'] })).toBe('none');
    expect(readFederatedMfaAssurance({ acr: 'urn:example:assurance:notmfa' })).toBe('none');
  });
});
