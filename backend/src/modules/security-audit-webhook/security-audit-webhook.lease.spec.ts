import {
  advanceAuditWebhookCursor,
  auditWebhookLeaseUntil,
  isEmptyAuditWebhookDelta,
  isAuditWebhookLeaseFree,
} from './security-audit-webhook.lease';

/*
  W3.43 (`BA-security-audit-webhook-05`): the three rules the lease rests on, as
  pure functions - free/held/expired, forward-only cursor, and the "nothing to
  write" check that keeps a busy tick from touching the row.
*/

const now = new Date('2026-10-12T10:00:00.000Z');
const cursor = (seconds: number, id: string) => ({
  createdAt: new Date(now.getTime() + seconds * 1000),
  id,
});

describe('audit webhook lease (W3.43)', () => {
  it('is free when nobody holds it', () => {
    expect(isAuditWebhookLeaseFree({ lockOwner: null, lockUntil: null }, now)).toBe(true);
    expect(isAuditWebhookLeaseFree({ lockOwner: null, lockUntil: new Date(now.getTime() + 1) }, now)).toBe(
      true,
    );
  });

  it('is held while the TTL runs, and free again once it passes', () => {
    expect(
      isAuditWebhookLeaseFree({ lockOwner: 'tick-a', lockUntil: new Date(now.getTime() + 1) }, now),
    ).toBe(false);
    expect(
      isAuditWebhookLeaseFree({ lockOwner: 'tick-a', lockUntil: new Date(now.getTime()) }, now),
    ).toBe(true);
    expect(
      isAuditWebhookLeaseFree({ lockOwner: 'tick-a', lockUntil: new Date(now.getTime() - 1) }, now),
    ).toBe(true);
  });

  it('treats a holder without a TTL as free, so a broken write cannot block the export', () => {
    expect(isAuditWebhookLeaseFree({ lockOwner: 'tick-a', lockUntil: null }, now)).toBe(true);
  });

  it('stamps the lease TTL from the tick clock', () => {
    expect(auditWebhookLeaseUntil(now, 60_000).toISOString()).toBe('2026-10-12T10:01:00.000Z');
  });

  it('never moves the cursor backwards', () => {
    expect(advanceAuditWebhookCursor(cursor(10, 'b'), cursor(5, 'z'))).toEqual(cursor(10, 'b'));
    expect(advanceAuditWebhookCursor(cursor(10, 'b'), cursor(20, 'a'))).toEqual(cursor(20, 'a'));
  });

  it('breaks a same-millisecond tie by id, in the same direction as the query', () => {
    expect(advanceAuditWebhookCursor(cursor(10, 'b'), cursor(10, 'a'))).toEqual(cursor(10, 'b'));
    expect(advanceAuditWebhookCursor(cursor(10, 'a'), cursor(10, 'b'))).toEqual(cursor(10, 'b'));
  });

  it('keeps the current cursor when the tick produced none', () => {
    expect(advanceAuditWebhookCursor(cursor(10, 'b'), null)).toEqual(cursor(10, 'b'));
    expect(advanceAuditWebhookCursor(null, cursor(10, 'b'))).toEqual(cursor(10, 'b'));
    expect(advanceAuditWebhookCursor(null, null)).toBeNull();
  });

  it('recognises a delta that changes nothing', () => {
    expect(isEmptyAuditWebhookDelta({})).toBe(true);
    expect(isEmptyAuditWebhookDelta({ sent: 0, failed: 0 })).toBe(true);
    expect(isEmptyAuditWebhookDelta({ sent: 1 })).toBe(false);
    expect(isEmptyAuditWebhookDelta({ pendingSince: null })).toBe(false);
    expect(isEmptyAuditWebhookDelta({ cursor: null })).toBe(false);
  });
});
