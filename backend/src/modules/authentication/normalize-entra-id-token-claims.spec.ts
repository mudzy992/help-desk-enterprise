import { normalizeEntraIdTokenClaims } from './normalize-entra-id-token-claims';

const tenantId = '11111111-1111-4111-8111-111111111111';
const objectId = '33333333-3333-4333-8333-333333333333';

describe('normalizeEntraIdTokenClaims', () => {
  it('normalizes required Entra identity claims', () => {
    expect(
      normalizeEntraIdTokenClaims({
        tenantId,
        payload: {
          oid: objectId.toUpperCase(),
          tid: tenantId.toUpperCase(),
          email: 'Agent@Example.com',
          name: ' Directory Agent ',
        },
      }),
    ).toEqual({
      externalSubject: objectId,
      email: 'agent@example.com',
      displayName: 'Directory Agent',
      tenantId,
      mfaAssurance: 'none',
    });
  });

  it('uses preferred_username when email is absent', () => {
    expect(
      normalizeEntraIdTokenClaims({
        tenantId,
        payload: {
          oid: objectId,
          tid: tenantId,
          preferred_username: 'agent@example.com',
          name: 'Agent',
        },
      }),
    ).toEqual({
      externalSubject: objectId,
      email: 'agent@example.com',
      displayName: 'Agent',
      tenantId,
      mfaAssurance: 'none',
    });
  });

  it('records the second factor the token proves and nothing more', () => {
    const payload = {
      oid: objectId,
      tid: tenantId,
      email: 'agent@example.com',
      name: 'Agent',
    };
    // W3.50 (`BA-privacy-07`): `amr` names the methods performed for this token.
    expect(
      normalizeEntraIdTokenClaims({ tenantId, payload: { ...payload, amr: ['pwd', 'mfa'] } })
        .mfaAssurance,
    ).toBe('mfa');
    expect(
      normalizeEntraIdTokenClaims({ tenantId, payload: { ...payload, amr: 'mfa' } }).mfaAssurance,
    ).toBe('mfa');
    // A password-only token is not a second factor, however the tenant is configured.
    expect(
      normalizeEntraIdTokenClaims({ tenantId, payload: { ...payload, amr: ['pwd'] } }).mfaAssurance,
    ).toBe('none');
    expect(normalizeEntraIdTokenClaims({ tenantId, payload }).mfaAssurance).toBe('none');
  });

  it('fails closed for incomplete or mismatched identity data', () => {
    const validPayload = {
      oid: objectId,
      tid: tenantId,
      email: 'agent@example.com',
      name: 'Agent',
    };
    expect(() =>
      normalizeEntraIdTokenClaims({
        tenantId,
        payload: { ...validPayload, oid: undefined },
      }),
    ).toThrow(/INVALID_CREDENTIALS/);
    expect(() =>
      normalizeEntraIdTokenClaims({
        tenantId,
        payload: { ...validPayload, name: '  ' },
      }),
    ).toThrow(/INVALID_CREDENTIALS/);
    expect(() =>
      normalizeEntraIdTokenClaims({
        tenantId,
        payload: {
          ...validPayload,
          email: undefined,
          preferred_username: 'agent',
        },
      }),
    ).toThrow(/INVALID_CREDENTIALS/);
    expect(() =>
      normalizeEntraIdTokenClaims({
        tenantId,
        payload: {
          ...validPayload,
          tid: '44444444-4444-4444-8444-444444444444',
        },
      }),
    ).toThrow(/INVALID_CREDENTIALS/);
  });
});
