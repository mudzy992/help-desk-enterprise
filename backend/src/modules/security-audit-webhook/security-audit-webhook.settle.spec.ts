import {
  auditWebhookEpochCursor,
  isAuditWebhookAction,
  type AuditWebhookCursor,
  type AuditWebhookRow,
} from './security-audit-webhook.batch';
import type {
  AuditWebhookConfig,
  AuditWebhookQuarantineCounts,
  AuditWebhookQuarantineInput,
  AuditWebhookQuarantineRange,
  AuditWebhookState,
  AuditWebhookStore,
} from './security-audit-webhook.delivery';
import { SecurityAuditWebhookDelivery } from './security-audit-webhook.delivery';
import { Logger } from '@nestjs/common';
import {
  noOpenTransactions,
  resolveAuditWebhookSettledBefore,
  type AuditWebhookOpenTransactions,
} from './security-audit-webhook.settle';
import { securityAuditWebhookSettleMilliseconds } from './security-audit-webhook.constants';
import type { AuditWebhookStateDelta } from './security-audit-webhook.lease';

/*
  W3.42 (`BA-security-audit-webhook-04`): the acceptance criterion is a scenario,
  not a formula - "a transaction open longer than the settle window and committed
  after newer rows must still be exported exactly once". So the last two tests
  below run the tick against a store that can hold a row invisible until the
  transaction commits, once with the commit-order horizon and once with the old
  wall-clock-only behaviour, and show the difference.
*/

const enabled: AuditWebhookConfig = {
  enabled: true,
  url: 'https://siem.internal.example/hook',
  secret: 's3cret',
  previousSecret: '',
  allowInsecureHttp: false,
  allowedTargets: 'siem.internal.example',
  enabledSince: new Date('2026-10-12T08:00:00.000Z'),
};

function row(id: string, createdAt: Date): AuditWebhookRow {
  return {
    id,
    createdAt,
    action: 'auth.login_failed',
    entityType: 'User',
    entityId: 'user-1',
    actorUserId: null,
    requestId: 'req-1',
    metadata: null,
  };
}

function emptyState(): AuditWebhookState {
  return {
    lockOwner: null,
    lockUntil: null,
    activeKeyId: null,
    keyRotatedAt: null,
    keyRotationsTotal: 0n,
    lastTickAt: null,
    lastTickOutcome: null,
    lastAttemptedAt: null,
    lastAttemptedCreatedAt: null,
    lastAttemptedId: null,
    rangeDigest: null,
    rangeDigestEvents: 0n,
    destinationFingerprint: null,
    cursor: null,
    pendingSince: null,
    sentTotal: 0n,
    failedTotal: 0n,
    droppedTotal: 0n,
    lastSuccessAt: null,
    lastErrorCode: null,
    quarantinedTotal: 0n,
    replayedTotal: 0n,
    expiredTotal: 0n,
  };
}

type SlowStore = {
  readonly store: AuditWebhookStore;
  readonly posted: string[][];
  readonly cursor: () => AuditWebhookCursor | null;
  /** The transaction commits: the row becomes visible to later ticks. */
  commit: () => void;
  /** What the store reports about open transactions at the next call. */
  setOpenTransactions: (value: AuditWebhookOpenTransactions) => void;
};

/**
 * A store whose `late` row is invisible until `commit()` - the exact shape of a
 * long transaction - and which answers the settle question from a value the test
 * controls.
 */
function makeSlowStore(visible: AuditWebhookRow[], late: AuditWebhookRow): SlowStore {
  let state = emptyState();
  let committed = false;
  let open: AuditWebhookOpenTransactions = noOpenTransactions;
  const posted: string[][] = [];
  const all = (): AuditWebhookRow[] => (committed ? [...visible, late] : [...visible]);
  const ordered = () =>
    all().sort(
      (left, right) =>
        left.createdAt.getTime() - right.createdAt.getTime() || left.id.localeCompare(right.id),
    );
  const isAfter = (candidate: AuditWebhookRow, cursor: AuditWebhookCursor) =>
    candidate.createdAt.getTime() > cursor.createdAt.getTime() ||
    (candidate.createdAt.getTime() === cursor.createdAt.getTime() && candidate.id > cursor.id);
  const store: AuditWebhookStore = {
    loadState: async () => state,
    acquireLease: async (owner) => {
      if (state.lockOwner !== null && state.lockOwner !== owner) {
        if (state.lockUntil !== null && state.lockUntil.getTime() > Date.now()) return false;
      }
      state = { ...state, lockOwner: owner, lockUntil: new Date(Date.now() + 600_000) };
      return true;
    },
    commitState: async (owner, delta: AuditWebhookStateDelta) => {
      if (state.lockOwner !== owner) return false;
      state = {
        ...state,
        cursor: delta.cursor === undefined ? state.cursor : delta.cursor,
        pendingSince: delta.pendingSince === undefined ? state.pendingSince : delta.pendingSince,
        lastSuccessAt: delta.lastSuccessAt === undefined ? state.lastSuccessAt : delta.lastSuccessAt,
        lastErrorCode: delta.lastErrorCode === undefined ? state.lastErrorCode : delta.lastErrorCode,
        lastTickAt: delta.lastTickAt === undefined ? state.lastTickAt : delta.lastTickAt,
        lastTickOutcome: delta.lastTickOutcome === undefined ? state.lastTickOutcome : delta.lastTickOutcome,
        lastAttemptedAt: delta.lastAttemptedAt === undefined ? state.lastAttemptedAt : delta.lastAttemptedAt,
        lastAttemptedCreatedAt:
          delta.lastAttemptedReached === undefined
            ? state.lastAttemptedCreatedAt
            : (delta.lastAttemptedReached?.createdAt ?? null),
        lastAttemptedId:
          delta.lastAttemptedReached === undefined
            ? state.lastAttemptedId
            : (delta.lastAttemptedReached?.id ?? null),
        rangeDigest: delta.rangeDigest === undefined ? state.rangeDigest : delta.rangeDigest,
        rangeDigestEvents: state.rangeDigestEvents + BigInt(delta.rangeDigestIncrement ?? 0),
        destinationFingerprint:
          delta.destinationFingerprint === undefined
            ? state.destinationFingerprint
            : delta.destinationFingerprint,
        sentTotal: state.sentTotal + BigInt(delta.sent ?? 0),
        failedTotal: state.failedTotal + BigInt(delta.failed ?? 0),
        droppedTotal: state.droppedTotal + BigInt(delta.dropped ?? 0),
        quarantinedTotal: state.quarantinedTotal + BigInt(delta.quarantined ?? 0),
        replayedTotal: state.replayedTotal + BigInt(delta.replayed ?? 0),
        expiredTotal: state.expiredTotal + BigInt(delta.expired ?? 0),
      };
      return true;
    },
    releaseLease: async (owner) => {
      if (state.lockOwner === owner) state = { ...state, lockOwner: null, lockUntil: null };
    },
    recordKeyRotation: async (input) => {
      if (state.activeKeyId === input.keyId) return;
      state = {
        ...state,
        activeKeyId: input.keyId,
        keyRotatedAt: input.now,
        keyRotationsTotal: state.keyRotationsTotal + 1n,
      };
    },
    openTransactions: async () => open,
    newestCursor: async (before) => {
      const list = ordered().filter(
        (entry) => isAuditWebhookAction(entry.action) && entry.createdAt.getTime() <= before.getTime(),
      );
      const last = list[list.length - 1];
      return last === undefined ? null : { createdAt: last.createdAt, id: last.id };
    },
    findBatch: async (cursor, before, take) =>
      ordered()
        .filter(
          (entry) =>
            isAuditWebhookAction(entry.action) &&
            entry.createdAt.getTime() <= before.getTime() &&
            isAfter(entry, cursor),
        )
        .slice(0, take),
    countAfter: async (cursor, before) =>
      ordered().filter(
        (entry) =>
          isAuditWebhookAction(entry.action) &&
          entry.createdAt.getTime() <= before.getTime() &&
          isAfter(entry, cursor),
      ).length,
    quarantineRange: async (_input: AuditWebhookQuarantineInput) => undefined,
    listPendingQuarantine: async (): Promise<readonly AuditWebhookQuarantineRange[]> => [],
    findQuarantineBatch: async () => [],
    markQuarantineAttempt: async () => undefined,
    markQuarantineReplayed: async () => undefined,
    markQuarantineExpired: async () => undefined,
    countQuarantine: async (): Promise<AuditWebhookQuarantineCounts> => ({ pending: 0, expired: 0 }),
  };
  return {
    store,
    posted,
    cursor: () => state.cursor,
    commit: () => {
      committed = true;
    },
    setOpenTransactions: (value) => {
      open = value;
    },
  };
}

function delivery(store: AuditWebhookStore, post: jest.Mock) {
  return new SecurityAuditWebhookDelivery(store, { load: async () => enabled } as never, post);
}

const okPost = () => jest.fn(async (_input: { body: string }) => ({ ok: true as const }));

/** The event ids the delivery actually put on the wire, in order. */
function postedIds(post: jest.Mock): string[] {
  return post.mock.calls.flatMap((call) => {
    const body = JSON.parse(call[0].body) as { events: { id: string }[] };
    return body.events.map((event) => event.id);
  });
}

describe('audit webhook settle horizon (W3.42)', () => {
  const now = new Date('2026-10-12T10:00:00.000Z');

  it('keeps the wall-clock window when nothing is open', () => {
    const settled = resolveAuditWebhookSettledBefore({
      now,
      settleMilliseconds: securityAuditWebhookSettleMilliseconds,
      openTransactions: noOpenTransactions,
    });
    expect(settled.toISOString()).toBe('2026-10-12T09:59:50.000Z');
  });

  it('never moves the window newer than the oldest open transaction', () => {
    const settled = resolveAuditWebhookSettledBefore({
      now,
      settleMilliseconds: securityAuditWebhookSettleMilliseconds,
      openTransactions: { oldest: new Date('2026-10-12T09:59:40.000Z'), unreadable: 0 },
    });
    expect(settled.toISOString()).toBe('2026-10-12T09:59:39.999Z');
  });

  it('ignores an open transaction newer than the wall-clock window', () => {
    const settled = resolveAuditWebhookSettledBefore({
      now,
      settleMilliseconds: securityAuditWebhookSettleMilliseconds,
      openTransactions: { oldest: new Date('2026-10-12T09:59:59.000Z'), unreadable: 0 },
    });
    expect(settled.toISOString()).toBe('2026-10-12T09:59:50.000Z');
  });

  it('exports a row committed after newer ones, exactly once', async () => {
    const late = row('late0001', new Date('2026-10-12T09:59:40.000Z'));
    const newer = row('newer001', new Date('2026-10-12T09:59:49.000Z'));
    const fake = makeSlowStore([newer], late);
    fake.setOpenTransactions({ oldest: new Date('2026-10-12T09:59:40.000Z'), unreadable: 0 });
    const post = okPost();
    const subject = delivery(fake.store, post as never);

    // Tick 1: the long transaction is still open, so nothing is settled - the
    // newer row is inside the settle window and the late one is not committed.
    expect(await subject.runTick(now)).toEqual({ status: 'idle' });
    expect(post).not.toHaveBeenCalled();

    // The transaction commits, and the next tick sees both rows in order.
    fake.commit();
    fake.setOpenTransactions(noOpenTransactions);
    const second = await subject.runTick(new Date('2026-10-12T10:00:10.000Z'));

    expect(second).toEqual({ status: 'sent', events: 2 });
    expect(postedIds(post as jest.Mock)).toEqual(['late0001', 'newer001']);
    expect(fake.cursor()).toEqual({ createdAt: newer.createdAt, id: newer.id });
  });

  it('would have lost that row under the wall-clock-only window', async () => {
    // Same rows, but the store reports no open transaction: this is the old
    // behaviour, and it is here as the recorded regression, not as a target.
    const late = row('late0001', new Date('2026-10-12T09:59:40.000Z'));
    const newer = row('newer001', new Date('2026-10-12T09:59:49.000Z'));
    const fake = makeSlowStore([newer], late);
    const post = okPost();
    const subject = delivery(fake.store, post as never);

    expect(await subject.runTick(now)).toEqual({ status: 'sent', events: 1 });
    fake.commit();
    const second = await subject.runTick(new Date('2026-10-12T10:00:10.000Z'));

    expect(second).toEqual({ status: 'idle' });
    expect(postedIds(post as jest.Mock)).toEqual(['newer001']);
  });

  it('warns when the role cannot read every open transaction', async () => {
    const fake = makeSlowStore([], row('late0001', new Date('2026-10-12T09:59:40.000Z')));
    fake.setOpenTransactions({ oldest: null, unreadable: 2 });
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      await delivery(fake.store, okPost() as never).runTick(now);
      expect(warn.mock.calls.map((call) => String(call[0])).join('\n')).toContain(
        'security_audit_webhook_settle_unreadable=2',
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe('audit webhook epoch cursor', () => {
  it('sorts every row after the epoch', () => {
    expect(auditWebhookEpochCursor.createdAt.getTime()).toBe(0);
    expect(auditWebhookEpochCursor.id).toBe('');
  });
});
