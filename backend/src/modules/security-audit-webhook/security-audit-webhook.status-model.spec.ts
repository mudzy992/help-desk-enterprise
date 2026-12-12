import { buildAuditWebhookStatus } from './security-audit-webhook.status-model';

/* W3.85 (`BA-security-audit-webhook-10`): `state: ok` only ever proved that the last
   POST returned 2xx. These tests pin the answer an operator actually needs - which
   event the receiver is complete up to, what is behind it, and whether the worker
   is still ticking - and that the address never appears in it. */

/*
  Paket 5.4.2 (stavka 4): the tile's state word and counters. Nothing here may
  carry the address, the secret or a response body - the model has no such field.
*/
describe('buildAuditWebhookStatus', () => {
  const now = new Date('2026-10-13T10:00:00.000Z');
  // W3.86: the row carries BIGINTs; the model turns every cumulative counter into
  // a decimal string, so the fixture stays bigint and the expectations are strings.
  const row = {
    pendingSince: null,
    sentTotal: 12n,
    failedTotal: 3n,
    droppedTotal: 0n,
    lastSuccessAt: new Date('2026-10-13T09:58:00.000Z'),
    lastErrorCode: null,
    quarantinedTotal: 0n,
    replayedTotal: 0n,
    expiredTotal: 0n,
  };

  it('is disabled when the export is switched off, whatever the counters say', () => {
    expect(buildAuditWebhookStatus({ enabled: false, now, state: row })).toMatchObject({
      state: 'disabled',
      sentTotal: '12',
      pendingSince: null,
      pendingMinutes: null,
    });
  });

  it('is ok when enabled and nothing is pending', () => {
    expect(buildAuditWebhookStatus({ enabled: true, now, state: row })).toMatchObject({
      state: 'ok',
      lastSuccessAt: '2026-10-13T09:58:00.000Z',
      lastErrorCode: null,
    });
  });

  it('is failing with the minutes of the streak and the last error code', () => {
    const failing = {
      ...row,
      pendingSince: new Date('2026-10-13T09:30:00.000Z'),
      lastErrorCode: 'HTTP_500',
    };
    expect(buildAuditWebhookStatus({ enabled: true, now, state: failing })).toMatchObject({
      state: 'failing',
      pendingSince: '2026-10-13T09:30:00.000Z',
      pendingMinutes: 30,
      lastErrorCode: 'HTTP_500',
    });
  });

  it('does not report a streak while the export is off, even with a leftover mark', () => {
    const leftover = { ...row, pendingSince: new Date('2026-10-13T09:30:00.000Z') };
    expect(buildAuditWebhookStatus({ enabled: false, now, state: leftover })).toMatchObject({
      state: 'disabled',
      pendingSince: null,
      pendingMinutes: null,
    });
  });

  it('reads zeros when the state row does not exist yet', () => {
    expect(buildAuditWebhookStatus({ enabled: true, now, state: null })).toEqual({
      state: 'ok',
      pendingSince: null,
      pendingMinutes: null,
      sentTotal: '0',
      failedTotal: '0',
      droppedTotal: '0',
      lastSuccessAt: null,
      lastErrorCode: null,
      quarantine: {
        pending: 0,
        expired: 0,
        quarantinedTotal: '0',
        replayedTotal: '0',
        expiredTotal: '0',
      },
      // W3.45: before the first tick records a key, the card says "unknown",
      // not "no rotation ever happened".
      key: { id: null, rotatedAt: null, rotations: '0' },
      // W3.85: no row means no heartbeat either - the card says so instead of
      // reading as a healthy export that simply has nothing to do.
      reconciliation: {
        deliveredThrough: null,
        backlog: { events: 0, oldestAt: null, lagMinutes: null },
        heartbeat: { at: null, ageMinutes: null, stale: true, outcome: null },
        lastAttempt: { at: null, reached: null },
        coverage: { digest: null, events: '0' },
        destination: { fingerprint: null },
      },
      generatedAt: '2026-10-13T10:00:00.000Z',
    });
  });

  it('surfaces which signing key is live and when it changed (W3.45)', () => {
    const rotatedAt = new Date('2026-10-13T09:30:00.000Z');
    expect(
      buildAuditWebhookStatus({
        enabled: true,
        now,
        state: { ...row, activeKeyId: '9f2c1a4b6d8e0f13', keyRotatedAt: rotatedAt, keyRotationsTotal: 2n },
      }),
    ).toMatchObject({
      key: { id: '9f2c1a4b6d8e0f13', rotatedAt: rotatedAt.toISOString(), rotations: '2' },
    });
  });

  it('surfaces the quarantine, because a skipped range must not be invisible (W3.22)', () => {
    const withQuarantine = {
      ...row,
      quarantinedTotal: 4n,
      replayedTotal: 3n,
      expiredTotal: 1n,
    };
    expect(
      buildAuditWebhookStatus({ enabled: true, now, state: withQuarantine, quarantine: { pending: 1, expired: 1 } }),
    ).toMatchObject({
      // The stream itself is healthy; the tile says what is still waiting.
      state: 'ok',
      quarantine: { pending: 1, expired: 1, quarantinedTotal: '4', replayedTotal: '3', expiredTotal: '1' },
    });
  });

  it('keeps the state word about delivery, and the quarantine as its own fact', () => {
    // A pending range with a healthy stream is not a delivery failure; it is a
    // separate number the operator (and the alarm) must look at.
    expect(
      buildAuditWebhookStatus({ enabled: true, now, state: row, quarantine: { pending: 2, expired: 0 } }),
    ).toMatchObject({ state: 'ok', quarantine: { pending: 2 } });
  });

  it('names the event the receiver is complete up to, and what sits behind it (W3.85)', () => {
    const status = buildAuditWebhookStatus({
      enabled: true,
      now,
      state: {
        ...row,
        cursorCreatedAt: new Date('2026-10-13T09:57:00.000Z'),
        cursorId: 'aud-500',
        lastTickAt: new Date('2026-10-13T09:59:00.000Z'),
        lastTickOutcome: 'delivered',
        rangeDigest: 'c'.repeat(64),
        rangeDigestEvents: 500n,
        destinationFingerprint: 'd'.repeat(16),
      },
      backlog: { events: 3, oldestAt: new Date('2026-10-13T09:55:00.000Z') },
      tickIntervalMinutes: 1,
    });
    expect(status.reconciliation.deliveredThrough).toEqual({
      createdAt: '2026-10-13T09:57:00.000Z',
      id: 'aud-500',
    });
    expect(status.reconciliation.backlog).toEqual({
      events: 3,
      oldestAt: '2026-10-13T09:55:00.000Z',
      lagMinutes: 5,
    });
    expect(status.reconciliation.heartbeat).toEqual({
      at: '2026-10-13T09:59:00.000Z',
      ageMinutes: 1,
      stale: false,
      outcome: 'delivered',
    });
    expect(status.reconciliation.coverage).toEqual({ digest: 'c'.repeat(64), events: '500' });
    expect(status.state).toBe('ok');
  });

  it('says the worker is stale while the state word still reads ok (W3.85)', () => {
    const status = buildAuditWebhookStatus({
      enabled: true,
      now,
      state: { ...row, cursorCreatedAt: new Date('2026-10-13T08:00:00.000Z'), cursorId: 'aud-1', lastTickAt: new Date('2026-10-13T08:30:00.000Z') },
      backlog: { events: 2, oldestAt: new Date('2026-10-13T08:40:00.000Z') },
      tickIntervalMinutes: 1,
    });
    expect(status.state).toBe('ok');
    expect(status.reconciliation.heartbeat.stale).toBe(true);
    expect(status.reconciliation.heartbeat.ageMinutes).toBe(90);
    expect(status.reconciliation.backlog.lagMinutes).toBe(80);
  });
});
