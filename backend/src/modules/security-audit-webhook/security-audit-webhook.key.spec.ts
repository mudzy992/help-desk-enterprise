import {
  assessAuditWebhookSecret,
  auditWebhookKeyId,
  generateAuditWebhookSecret,
  securityAuditWebhookMinimumSecretLength,
} from './security-audit-webhook.key';

/*
  W3.45 (`BA-security-audit-webhook-07`): the entropy policy and the key identity.
  The generated option must always pass its own policy - that is the property an
  operator relies on when the message says "use the generator".
*/

describe('audit webhook key (W3.45)', () => {
  it('derives a stable, short key id from a secret', () => {
    const id = auditWebhookKeyId('vTx3Qm9pLrz2Kd7WbYf4Nc8HsA6Je1Ug');
    expect(id).toMatch(/^[0-9a-f]{16}$/u);
    expect(auditWebhookKeyId('vTx3Qm9pLrz2Kd7WbYf4Nc8HsA6Je1Ug')).toBe(id);
    expect(auditWebhookKeyId('vTx3Qm9pLrz2Kd7WbYf4Nc8HsA6Je1Uh')).not.toBe(id);
  });

  it('never puts the secret into the id', () => {
    const secret = generateAuditWebhookSecret();
    expect(auditWebhookKeyId(secret)).not.toContain(secret.slice(0, 8));
  });

  it('generates a value that passes the policy', () => {
    for (let index = 0; index < 20; index += 1) {
      const generated = generateAuditWebhookSecret();
      expect(generated.length).toBeGreaterThanOrEqual(securityAuditWebhookMinimumSecretLength);
      expect(assessAuditWebhookSecret(generated)).toEqual({ ok: true });
      expect(auditWebhookKeyId(generated)).toMatch(/^[0-9a-f]{16}$/u);
    }
  });

  it('generates a different secret each time', () => {
    expect(generateAuditWebhookSecret()).not.toBe(generateAuditWebhookSecret());
  });

  it('rejects a secret below the length floor', () => {
    const verdict = assessAuditWebhookSecret('aB3-dE7-gH1-jK5-lM9');
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.reason).toContain('at least 32 characters');
  });

  it('rejects placeholder words even when long enough', () => {
    const verdict = assessAuditWebhookSecret('changeme-changeme-changeme-changeme-1');
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.reason).toContain('placeholder');
  });

  it('rejects a repeated character and a tiny alphabet', () => {
    expect(assessAuditWebhookSecret('a'.repeat(40)).ok).toBe(false);
    expect(assessAuditWebhookSecret('ababababababababababababababababab').ok).toBe(false);
  });

  it('rejects digits only', () => {
    const verdict = assessAuditWebhookSecret('12345678901234567890123456789012');
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.reason).toContain('digits');
  });

  it('accepts a base64 or hex secret of 32 random bytes', () => {
    expect(assessAuditWebhookSecret(generateAuditWebhookSecret())).toEqual({ ok: true });
    expect(assessAuditWebhookSecret('9f2c1a4b6d8e0f1357a9c2e4d6b8f0a1c3e5d7f9a2b4c6d8')).toEqual({
      ok: true,
    });
  });
});
