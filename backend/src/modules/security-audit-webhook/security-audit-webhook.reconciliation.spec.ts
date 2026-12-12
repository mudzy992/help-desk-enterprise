import {
  buildAuditWebhookReconciliation,
  destinationFingerprint,
  foldCoverageDigest,
  heartbeatStaleness,
} from './security-audit-webhook.reconciliation';

/**
 * W3.85 (`BA-security-audit-webhook-10`): "ok" was not a reconciliation answer.
 *
 * The finding: the status card proved that the last POST returned 2xx, and nothing
 * about what the receiver actually holds. These tests pin the four things that make
 * the card answerable — the cursor, the backlog, the heartbeat and the digest — and
 * the one thing that must never appear: the address or the secret.
 */
const now = new Date('2028-01-16T12:00:00.000Z');
const minutes = (count: number) => new Date(now.getTime() - count * 60_000);

describe('destination fingerprint', () => {
  it('is stable, short, and never the address itself', () => {
    const url = 'https://hooks.example.com/audit/abc';
    const first = destinationFingerprint(url);
    expect(first).toBe(destinationFingerprint(url));
    expect(first).toHaveLength(16);
    expect(first).not.toContain('hooks');
    expect(first).not.toContain('example');
    expect(first).not.toContain('abc');
  });

  it('changes when the destination is re-pointed, so the epoch is provable', () => {
    expect(destinationFingerprint('https://a.example.com/x')).not.toBe(
      destinationFingerprint('https://b.example.com/x'),
    );
  });

  it('treats a blank destination as absent, not as a real hash', () => {
    expect(destinationFingerprint('')).toBeNull();
    expect(destinationFingerprint('   ')).toBeNull();
    expect(destinationFingerprint(null)).toBeNull();
    expect(destinationFingerprint(undefined)).toBeNull();
  });
});

describe('coverage digest', () => {
  it('commits to the order and the set of exported ids', () => {
    const one = foldCoverageDigest(null, ['e1', 'e2']);
    expect(one).toHaveLength(64);
    expect(foldCoverageDigest(null, ['e1', 'e2'])).toBe(one);
    expect(foldCoverageDigest(null, ['e2', 'e1'])).not.toBe(one);
    expect(foldCoverageDigest(null, ['e1'])).not.toBe(one);
    expect(foldCoverageDigest(null, ['e1', 'e2', 'e3'])).not.toBe(one);
  });

  it('chains: the second fold on a digest differs from folding the same ids cold', () => {
    const first = foldCoverageDigest(null, ['e1']);
    const chained = foldCoverageDigest(first, ['e2']);
    expect(chained).not.toBe(foldCoverageDigest(null, ['e2']));
    expect(chained).toBe(foldCoverageDigest(first, ['e2']));
  });

  it('an empty batch keeps the previous digest - an idle tick proves nothing new', () => {
    const digest = foldCoverageDigest(null, ['e1']);
    expect(foldCoverageDigest(digest, [])).toBe(digest);
    expect(foldCoverageDigest(null, [])).toBeNull();
  });
});

describe('heartbeat staleness', () => {
  it('is stale when no tick ever wrote a heartbeat', () => {
    expect(heartbeatStaleness({ now, lastTickAt: null, intervalMinutes: 1 })).toEqual({
      ageMinutes: null,
      stale: true,
    });
  });

  it('allows three intervals late and no more', () => {
    expect(heartbeatStaleness({ now, lastTickAt: minutes(2), intervalMinutes: 1 }).stale).toBe(false);
    expect(heartbeatStaleness({ now, lastTickAt: minutes(3), intervalMinutes: 1 }).stale).toBe(true);
  });

  it('never reports a negative age from a clock skew', () => {
    const future = new Date(now.getTime() + 5 * 60_000);
    expect(heartbeatStaleness({ now, lastTickAt: future, intervalMinutes: 1 }).ageMinutes).toBe(0);
  });
});

describe('the reconciliation block', () => {
  it('states the cursor, the backlog, the heartbeat and the epoch in one place', () => {
    const block = buildAuditWebhookReconciliation({
      now,
      state: {
        cursor: { createdAt: minutes(10), id: 'aud-500' },
        lastTickAt: minutes(1),
        lastTickOutcome: 'delivered',
        lastAttemptedAt: minutes(1),
        lastAttemptedCreatedAt: minutes(1),
        lastAttemptedId: 'aud-520',
        rangeDigest: 'a'.repeat(64),
        rangeDigestEvents: 500n,
        destinationFingerprint: 'f'.repeat(16),
      },
      backlogEvents: 20,
      oldestBacklogAt: minutes(4),
      tickIntervalMinutes: 1,
    });
    expect(block.deliveredThrough).toEqual({ createdAt: minutes(10).toISOString(), id: 'aud-500' });
    expect(block.backlog).toEqual({ events: 20, oldestAt: minutes(4).toISOString(), lagMinutes: 4 });
    expect(block.heartbeat).toEqual({
      at: minutes(1).toISOString(),
      ageMinutes: 1,
      stale: false,
      outcome: 'delivered',
    });
    expect(block.lastAttempt).toEqual({
      at: minutes(1).toISOString(),
      reached: { createdAt: minutes(1).toISOString(), id: 'aud-520' },
    });
    expect(block.coverage).toEqual({ digest: 'a'.repeat(64), events: '500' });
    expect(block.destination.fingerprint).toBe('f'.repeat(16));
  });

  it('reports an empty backlog as no lag rather than as zero minutes of lag', () => {
    const block = buildAuditWebhookReconciliation({
      now,
      state: { cursor: { createdAt: minutes(10), id: 'aud-500' }, lastTickAt: minutes(1) },
      backlogEvents: 0,
      // A stale timestamp that the caller forgot to clear must not become a lag.
      oldestBacklogAt: minutes(600),
      tickIntervalMinutes: 1,
    });
    expect(block.backlog).toEqual({ events: 0, oldestAt: null, lagMinutes: null });
  });

  it('a row that predates the migration is honest about it, not flattering', () => {
    const block = buildAuditWebhookReconciliation({
      now,
      state: { cursor: null },
      tickIntervalMinutes: 1,
    });
    expect(block.deliveredThrough).toBeNull();
    expect(block.heartbeat).toEqual({ at: null, ageMinutes: null, stale: true, outcome: null });
    expect(block.lastAttempt).toEqual({ at: null, reached: null });
    expect(block.coverage).toEqual({ digest: null, events: '0' });
    expect(block.destination.fingerprint).toBeNull();
  });

  it('a stopped worker is visible as a stale heartbeat while `ok` still reads ok', () => {
    const block = buildAuditWebhookReconciliation({
      now,
      state: { cursor: { createdAt: minutes(120), id: 'aud-500' }, lastTickAt: minutes(90), lastTickOutcome: 'failed' },
      backlogEvents: 7,
      oldestBacklogAt: minutes(60),
      tickIntervalMinutes: 1,
    });
    expect(block.heartbeat.stale).toBe(true);
    expect(block.heartbeat.outcome).toBe('failed');
    expect(block.backlog.lagMinutes).toBe(60);
  });

  it('has no row at all: nothing claimed, everything absent', () => {
    const block = buildAuditWebhookReconciliation({ now, state: null });
    expect(block.deliveredThrough).toBeNull();
    expect(block.heartbeat.stale).toBe(true);
    expect(block.backlog.events).toBe(0);
  });

  it('carries no address, secret or audit content', () => {
    const block = buildAuditWebhookReconciliation({
      now,
      state: {
        cursor: { createdAt: minutes(1), id: 'aud-1' },
        lastTickAt: now,
        lastTickOutcome: 'delivered',
        rangeDigest: 'a'.repeat(64),
        rangeDigestEvents: 1n,
        destinationFingerprint: destinationFingerprint('https://hooks.example.com/secret-path'),
      },
      tickIntervalMinutes: 1,
    });
    const serialized = JSON.stringify(block);
    expect(serialized).not.toContain('hooks.example.com');
    expect(serialized).not.toContain('secret-path');
    expect(serialized).not.toContain('whsec');
  });
});
