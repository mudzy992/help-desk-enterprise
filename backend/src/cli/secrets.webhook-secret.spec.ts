import { webhookSecret } from './secrets';
import {
  assessAuditWebhookSecret,
  auditWebhookKeyId,
} from '../modules/security-audit-webhook/security-audit-webhook.key';

/*
  W3.45 (`BA-security-audit-webhook-07`): the generated option. The command is a
  pure printer - no database, no settings - so it can run where the export secret
  is being handed over.
*/
describe('secrets webhook-secret (W3.45)', () => {
  let log: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    log.mockRestore();
    error.mockRestore();
  });

  it('prints a secret that passes the policy, together with its key id', () => {
    expect(webhookSecret(1, null)).toBe(0);
    const line = String(log.mock.calls[0][0]);
    const match = /^secret=(?<secret>\S+) key_id=(?<id>[0-9a-f]{16})$/u.exec(line);
    expect(match).not.toBeNull();
    const secret = match?.groups?.secret ?? '';
    expect(assessAuditWebhookSecret(secret)).toEqual({ ok: true });
    expect(match?.groups?.id).toBe(auditWebhookKeyId(secret));
    expect(error).not.toHaveBeenCalled();
  });

  it('prints two different secrets in a rotation pair', () => {
    expect(webhookSecret(2, null)).toBe(0);
    const secrets = log.mock.calls.map((call) => String(call[0]).split(' ')[0]);
    expect(secrets).toHaveLength(2);
    expect(secrets[0]).not.toBe(secrets[1]);
  });

  it('accepts a strong secret on --check and prints only its id', () => {
    const strong = 'vTx3Qm9pLrz2Kd7WbYf4Nc8HsA6Je1Ug';
    expect(webhookSecret(1, strong)).toBe(0);
    expect(String(log.mock.calls[0][0])).toBe(`ok key_id=${auditWebhookKeyId(strong)}`);
    expect(JSON.stringify(log.mock.calls)).not.toContain(strong);
  });

  it('rejects a weak secret on --check with the reason', () => {
    expect(webhookSecret(1, 'short-secret')).toBe(1);
    expect(String(error.mock.calls[0][0])).toContain('at least 32 characters');
    expect(log).not.toHaveBeenCalled();
  });
});
