import { buildAuditWebhookStatus } from './security-audit-webhook.status-model';

/*
  Paket 5.4.2 (stavka 4): the tile's state word and counters. Nothing here may
  carry the address, the secret or a response body - the model has no such field.
*/
describe('buildAuditWebhookStatus', () => {
  const now = new Date('2026-10-13T10:00:00.000Z');
  const row = {
    pendingSince: null,
    sentTotal: 12,
    failedTotal: 3,
    droppedTotal: 0,
    lastSuccessAt: new Date('2026-10-13T09:58:00.000Z'),
    lastErrorCode: null,
    quarantinedTotal: 0,
    replayedTotal: 0,
    expiredTotal: 0,
  };

  it('is disabled when the export is switched off, whatever the counters say', () => {
    expect(buildAuditWebhookStatus({ enabled: false, now, state: row })).toMatchObject({
      state: 'disabled',
      sentTotal: 12,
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
      sentTotal: 0,
      failedTotal: 0,
      droppedTotal: 0,
      lastSuccessAt: null,
      lastErrorCode: null,
      quarantine: {
        pending: 0,
        expired: 0,
        quarantinedTotal: 0,
        replayedTotal: 0,
        expiredTotal: 0,
      },
      // W3.45: before the first tick records a key, the card says "unknown",
      // not "no rotation ever happened".
      key: { id: null, rotatedAt: null, rotations: 0 },
      generatedAt: '2026-10-13T10:00:00.000Z',
    });
  });

  it('surfaces which signing key is live and when it changed (W3.45)', () => {
    const rotatedAt = new Date('2026-10-13T09:30:00.000Z');
    expect(
      buildAuditWebhookStatus({
        enabled: true,
        now,
        state: { ...row, activeKeyId: '9f2c1a4b6d8e0f13', keyRotatedAt: rotatedAt, keyRotationsTotal: 2 },
      }),
    ).toMatchObject({
      key: { id: '9f2c1a4b6d8e0f13', rotatedAt: rotatedAt.toISOString(), rotations: 2 },
    });
  });

  it('surfaces the quarantine, because a skipped range must not be invisible (W3.22)', () => {
    const withQuarantine = {
      ...row,
      quarantinedTotal: 4,
      replayedTotal: 3,
      expiredTotal: 1,
    };
    expect(
      buildAuditWebhookStatus({ enabled: true, now, state: withQuarantine, quarantine: { pending: 1, expired: 1 } }),
    ).toMatchObject({
      // The stream itself is healthy; the tile says what is still waiting.
      state: 'ok',
      quarantine: { pending: 1, expired: 1, quarantinedTotal: 4, replayedTotal: 3, expiredTotal: 1 },
    });
  });

  it('keeps the state word about delivery, and the quarantine as its own fact', () => {
    // A pending range with a healthy stream is not a delivery failure; it is a
    // separate number the operator (and the alarm) must look at.
    expect(
      buildAuditWebhookStatus({ enabled: true, now, state: row, quarantine: { pending: 2, expired: 0 } }),
    ).toMatchObject({ state: 'ok', quarantine: { pending: 2 } });
  });
});
