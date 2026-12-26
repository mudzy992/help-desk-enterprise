import {
  redactSensitiveExportText,
  redactSensitiveExportValue,
  sensitiveExportRedactedValue,
} from './sensitive-export-redaction';

describe('sensitive export redaction (W9.17, BA-obs-03)', () => {
  it('recursively redacts secret and direct-identifier fields without mutating source metadata', () => {
    const source = {
      format: 'json',
      recordCount: 3,
      email: 'bundle-user@example.test',
      nested: {
        phoneNumber: '+387 61 123 456',
        actorUserId: 'bundle-user-id-canary',
        authorization: 'Bearer bundle-audit-token-canary',
        safeCount: 2,
      },
      payload: {
        body: 'bundle-private-body-canary',
      },
      safeStatus: 'accepted',
      note: 'contact bundle-note@example.test from 203.0.113.44',
    } as const;

    const redacted = redactSensitiveExportValue(source) as Record<string, unknown>;
    const serialized = JSON.stringify(redacted);

    expect(redacted.format).toBe('json');
    expect(redacted.recordCount).toBe(3);
    expect(redacted.email).toBe(sensitiveExportRedactedValue);
    expect(serialized).not.toContain('bundle-user@example.test');
    expect(serialized).not.toContain('+387 61 123 456');
    expect(serialized).not.toContain('bundle-user-id-canary');
    expect(serialized).not.toContain('bundle-audit-token-canary');
    expect(serialized).not.toContain('bundle-private-body-canary');
    expect(serialized).not.toContain('bundle-note@example.test');
    expect(serialized).not.toContain('203.0.113.44');
    expect(serialized).toContain('"safeStatus":"accepted"');
    expect(source.email).toBe('bundle-user@example.test');
    expect(source.nested.phoneNumber).toBe('+387 61 123 456');
  });

  it('redacts nested JSON and inline sensitive fields before they can be serialized', () => {
    const jsonMessage = JSON.stringify({
      event: 'provider_rejected',
      email: 'inline-user@example.test',
      message: 'bundle-private-message-canary',
      headers: { cookie: 'session=bundle-cookie-canary' },
      status: 502,
    });
    const structured = JSON.parse(redactSensitiveExportText(jsonMessage)) as Record<string, unknown>;
    const inline = redactSensitiveExportText(
      'email=inline-user@example.test phone=+387 61 123 456 secret=bundle-secret-canary source 203.0.113.44 host=api.internal',
    );

    expect(structured).toMatchObject({
      event: 'provider_rejected',
      email: sensitiveExportRedactedValue,
      message: sensitiveExportRedactedValue,
      headers: sensitiveExportRedactedValue,
      status: 502,
    });
    for (const canary of [
      'inline-user@example.test',
      'bundle-private-message-canary',
      'bundle-cookie-canary',
      'bundle-secret-canary',
    ]) {
      expect(redactSensitiveExportText(jsonMessage)).not.toContain(canary);
      expect(inline).not.toContain(canary);
    }
    expect(inline).not.toContain('+387 61 123 456');
    expect(inline).not.toContain('203.0.113.44');
    expect(inline).toContain('host=api.internal');
  });

  it('masks common payment identifiers and keeps ordinary dates and counters', () => {
    const output = redactSensitiveExportText(
      'card=4111 1111 1111 1111 ssn=123-45-6789 created=2026-12-26 count=20261226',
    );

    expect(output).not.toContain('4111 1111 1111 1111');
    expect(output).not.toContain('123-45-6789');
    expect(output).toContain('created=2026-12-26');
    expect(output).toContain('count=20261226');
  });

  it('redacts free-form nested bodies and is idempotent', () => {
    const first = redactSensitiveExportText(
      'provider response={"email":"body-user@example.test","message":"private canary"} status=502',
    );

    expect(first).not.toContain('body-user@example.test');
    expect(first).not.toContain('private canary');
    expect(first).toContain('status=502');
    expect(redactSensitiveExportText(first)).toBe(first);
  });
});
