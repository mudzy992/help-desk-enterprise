import type { AuditWebhookRow } from './security-audit-webhook.batch';
import {
  auditWebhookRedactedValue,
  isSensitiveAuditWebhookKey,
  prepareAuditWebhookBatch,
  prepareAuditWebhookEvent,
  securityAuditWebhookPayloadLimits,
  securityAuditWebhookPayloadRejectionCodes,
} from './security-audit-webhook.payload';

/*
  W3.46 (`BA-security-audit-webhook-08`): what may leave the building.

  Each rule is mechanical on purpose - an operator reading a quarantine code must
  know which one fired, and the producer-side registry (which knows the intent)
  stays the place where an action is defined.
*/

const now = new Date('2026-10-14T10:00:00.000Z');

function row(overrides: Partial<AuditWebhookRow> = {}): AuditWebhookRow {
  return {
    id: 'row-1',
    createdAt: now,
    action: 'auth.login_failed',
    entityType: 'user',
    entityId: 'user-1',
    actorUserId: null,
    requestId: 'req-1',
    metadata: { reason: 'bad-password' },
    ...overrides,
  };
}

describe('audit webhook payload contract (W3.46)', () => {
  it('exports an event whose metadata is inside the action schema', () => {
    const prepared = prepareAuditWebhookEvent(
      row({ metadata: { accountKey: 'alice', reason: 'bad-password' } }),
    );
    expect(prepared).toMatchObject({
      ok: true,
      event: {
        id: 'row-1',
        occurredAt: now.toISOString(),
        action: 'auth.login_failed',
        metadata: { accountKey: 'alice', reason: 'bad-password' },
      },
      droppedKeys: 0,
      redactedKeys: 0,
    });
  });

  it('drops a top-level key the action schema does not allow, and says how many', () => {
    const prepared = prepareAuditWebhookEvent(
      row({ metadata: { reason: 'x', internalNotes: 'not for the SIEM' } }),
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.event.metadata).toEqual({ reason: 'x' });
    expect(prepared.droppedKeys).toBe(1);
  });

  it('redacts a secret-looking value at any depth, even inside an allowed key', () => {
    const prepared = prepareAuditWebhookEvent(
      row({
        action: 'user.updated',
        metadata: {
          displayName: 'Alice',
          after: { displayName: 'Alice', password: 'hunter2', apiKey: 'k-123' },
        },
      }),
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    const metadata = prepared.event.metadata as Record<string, unknown>;
    expect(metadata.after).toEqual({
      displayName: 'Alice',
      password: auditWebhookRedactedValue,
      apiKey: auditWebhookRedactedValue,
    });
    expect(prepared.redactedKeys).toBe(2);
    // The redacted values are gone from the serialized event, not just the object.
    expect(JSON.stringify(prepared.event)).not.toContain('hunter2');
  });

  it('keeps the shape of a nested object and redacts only the value', () => {
    const prepared = prepareAuditWebhookEvent(
      row({
        action: 'user.updated',
        metadata: {
          displayName: 'Alice',
          after: { displayName: 'Alice', tokens: ['a', 'b'], flags: { directoryKind: 'entra' } },
        },
      }),
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect((prepared.event.metadata as { after: unknown }).after).toEqual({
      displayName: 'Alice',
      tokens: auditWebhookRedactedValue,
      flags: { directoryKind: 'entra' },
    });
    expect(prepared.redactedKeys).toBe(1);
  });

  it('rejects an action that has no registered schema', () => {
    const prepared = prepareAuditWebhookEvent(row({ action: 'auth.w346_unknown' }));
    expect(prepared).toEqual({
      ok: false,
      code: securityAuditWebhookPayloadRejectionCodes.unknownAction,
    });
  });

  it('rejects metadata nested deeper than the budget', () => {
    let deep: Record<string, unknown> = { value: 1 };
    for (let level = 0; level < securityAuditWebhookPayloadLimits.maxEventDepth + 1; level += 1) {
      deep = { nested: deep };
    }
    const prepared = prepareAuditWebhookEvent(
      row({ action: 'user.updated', metadata: { after: deep } }),
    );
    expect(prepared).toEqual({ ok: false, code: securityAuditWebhookPayloadRejectionCodes.tooDeep });
  });

  it('rejects an event above the byte budget', () => {
    const prepared = prepareAuditWebhookEvent(
      row({ metadata: { reason: 'x'.repeat(securityAuditWebhookPayloadLimits.maxEventBytes) } }),
    );
    expect(prepared).toEqual({ ok: false, code: securityAuditWebhookPayloadRejectionCodes.tooLarge });
  });

  it('rejects a value that is not JSON at all', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(
      prepareAuditWebhookEvent(row({ action: 'user.updated', metadata: { after: cyclic } })),
    ).toEqual({ ok: false, code: securityAuditWebhookPayloadRejectionCodes.unserializable });
    expect(prepareAuditWebhookEvent(row({ metadata: 'not-an-object' }))).toEqual({
      ok: false,
      code: securityAuditWebhookPayloadRejectionCodes.unserializable,
    });
  });

  it('turns a Date into an ISO string instead of an empty object', () => {
    const prepared = prepareAuditWebhookEvent(
      row({ metadata: { reason: 'x', accountKey: now } }),
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect((prepared.event.metadata as { accountKey: string }).accountKey).toBe(now.toISOString());
  });

  it('treats null metadata as an empty object and keeps the event', () => {
    const prepared = prepareAuditWebhookEvent(row({ metadata: null }));
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.event.metadata).toBeNull();
  });

  it('names the keys that look like secrets', () => {
    for (const key of ['password', 'dbPassword', 'api_key', 'apiKey', 'Authorization', 'cookie', 'privateKey', 'otp', 'sessionId', 'csrfToken']) {
      expect(isSensitiveAuditWebhookKey(key)).toBe(true);
    }
    for (const key of ['reason', 'displayName', 'entityId', 'roleKey']) {
      expect(isSensitiveAuditWebhookKey(key)).toBe(false);
    }
  });
});

describe('audit webhook batch budget (W3.46)', () => {
  const rows = (count: number, metadata: Record<string, unknown> = { reason: 'x' }) =>
    Array.from({ length: count }, (_unused, index) =>
      row({ id: `row-${index}`, createdAt: new Date(now.getTime() + index), metadata }),
    );

  it('sends the accepted prefix and names the first row that may not leave', () => {
    const prepared = prepareAuditWebhookBatch([
      row({ id: 'a' }),
      row({ id: 'b' }),
      row({ id: 'c', action: 'auth.w346_unknown' }),
      row({ id: 'd' }),
    ]);
    expect(prepared.events.map((event) => event.id)).toEqual(['a', 'b']);
    expect(prepared.rows.map((candidate) => candidate.id)).toEqual(['a', 'b']);
    expect(prepared.rejected?.row.id).toBe('c');
    expect(prepared.rejected?.code).toBe(securityAuditWebhookPayloadRejectionCodes.unknownAction);
  });

  it('closes the body before the byte budget instead of posting an oversized batch', () => {
    // Seven events of ~7.5 KiB are still inside the body; the next one is not.
    const big = { reason: 'x'.repeat(7_400) };
    const prepared = prepareAuditWebhookBatch(rows(90, big));
    expect(prepared.rejected).toBeNull();
    expect(prepared.closedByBytes).toBe(true);
    expect(prepared.events.length).toBeGreaterThan(1);
    expect(prepared.events.length).toBeLessThan(90);
    expect(JSON.stringify(prepared.events)).toBeTruthy();
    expect(prepared.events.length * 7_400).toBeLessThanOrEqual(
      securityAuditWebhookPayloadLimits.maxBatchBytes,
    );
  });

  it('keeps a whole small batch together', () => {
    const prepared = prepareAuditWebhookBatch(rows(5));
    expect(prepared.events).toHaveLength(5);
    expect(prepared.rows).toHaveLength(5);
    expect(prepared.rejected).toBeNull();
    expect(prepared.closedByBytes).toBe(false);
    expect(prepared.droppedKeys).toBe(0);
  });

  it('sums the redaction and drop counters of the batch', () => {
    const prepared = prepareAuditWebhookBatch([
      row({ id: 'a', metadata: { reason: 'x', extra: 1 } }),
      row({ id: 'b', action: 'user.updated', metadata: { after: { password: 'p' } } }),
    ]);
    expect(prepared.droppedKeys).toBe(1);
    expect(prepared.redactedKeys).toBe(1);
  });
});
