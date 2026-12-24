import { createHmac } from 'node:crypto';
import {
  auditWebhookEpochCursor,
  buildAuditWebhookBatch,
  isAuditWebhookAction,
  signAuditWebhookBody,
  type AuditWebhookRow,
} from './security-audit-webhook.batch';
import {
  createAuditWebhookPoster,
  isValidAuditWebhookUrl,
  nodeAuditWebhookRequest,
  type AuditWebhookPostResult,
  type AuditWebhookPoster,
  type AuditWebhookRequestInput,
} from './security-audit-webhook.poster';
import {
  SecurityAuditWebhookConfigLoader,
  SecurityAuditWebhookDelivery,
  type AuditWebhookConfig,
  type AuditWebhookKeyRotationInput,
  type AuditWebhookState,
  type AuditWebhookStore,
} from './security-audit-webhook.delivery';
import {
  securityAuditWebhookBatchSize,
  securityAuditWebhookGiveUpMilliseconds,
  securityAuditWebhookQuarantineRetentionMilliseconds,
  securityAuditWebhookSettleMilliseconds,
} from './security-audit-webhook.constants';
import type { AuditWebhookOpenTransactions } from './security-audit-webhook.settle';
import type { AuditWebhookStateDelta } from './security-audit-webhook.lease';
import { Logger } from '@nestjs/common';
import * as http from 'node:http';
import { auditWebhookKeyId, generateAuditWebhookSecret } from './security-audit-webhook.key';
import {
  prepareAuditWebhookEvent,
  securityAuditWebhookPayloadLimits,
} from './security-audit-webhook.payload';
import { securityAuditWebhookPayloadQuarantineReason } from './security-audit-webhook.constants';
import { securityAuditWebhookLeaseMilliseconds } from './security-audit-webhook.constants';
import { resolveAuditWebhookSettledBefore } from './security-audit-webhook.settle';
import { securityAuditWebhookSettings } from '../settings/definitions/security-audit-webhook-settings';
import { settingKeys } from '../settings/setting-keys';

type PostInput = Parameters<AuditWebhookPoster>[0];
type PostResult = Promise<AuditWebhookPostResult>;

const now = new Date('2026-10-12T10:00:00.000Z');

function row(
  index: number,
  action = 'auth.login_failed',
  createdAt = new Date(now.getTime() - 60_000 + index),
): AuditWebhookRow {
  return {
    id: `row${String(index).padStart(4, '0')}`,
    createdAt,
    action,
    entityType: 'User',
    entityId: 'user-1',
    actorUserId: null,
    requestId: 'req-1',
    metadata: { reason: 'x' },
  };
}

type FakeQuarantineRow = {
  id: string;
  key: string;
  from: { createdAt: Date; id: string };
  to: { createdAt: Date; id: string };
  eventCount: number;
  expiresAt: Date;
  reason: string;
  lastErrorCode: string;
  state: 'PENDING' | 'REPLAYED' | 'EXPIRED';
  replayAttempts: number;
  replayedEvents: number | null;
  missingEvents: number | null;
};

type StoreOptions = {
  /** W3.42: the open transactions the store would see at this tick. */
  openTransactions?: () => AuditWebhookOpenTransactions;
  /** W3.43: makes every commit fail, as if another tick had taken the lease. */
  rejectCommit?: boolean;
};

function makeStore(
  rows: AuditWebhookRow[],
  initial: Partial<AuditWebhookState> = {},
  options: StoreOptions = {},
) {
  let state: AuditWebhookState = {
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
    ...initial,
  };
  const saves: AuditWebhookState[] = [];
  const rotations: AuditWebhookKeyRotationInput[] = [];
  const applyDelta = (base: AuditWebhookState, delta: AuditWebhookStateDelta): AuditWebhookState => ({
    ...base,
    cursor: delta.cursor === undefined ? base.cursor : delta.cursor,
    pendingSince: delta.pendingSince === undefined ? base.pendingSince : delta.pendingSince,
    lastSuccessAt: delta.lastSuccessAt === undefined ? base.lastSuccessAt : delta.lastSuccessAt,
    lastErrorCode: delta.lastErrorCode === undefined ? base.lastErrorCode : delta.lastErrorCode,
    // W3.85: the fake keeps the reconciliation facts the real store writes.
    lastTickAt: delta.lastTickAt === undefined ? base.lastTickAt : delta.lastTickAt,
    lastTickOutcome: delta.lastTickOutcome === undefined ? base.lastTickOutcome : delta.lastTickOutcome,
    lastAttemptedAt: delta.lastAttemptedAt === undefined ? base.lastAttemptedAt : delta.lastAttemptedAt,
    lastAttemptedCreatedAt:
      delta.lastAttemptedReached === undefined
        ? base.lastAttemptedCreatedAt
        : (delta.lastAttemptedReached?.createdAt ?? null),
    lastAttemptedId:
      delta.lastAttemptedReached === undefined ? base.lastAttemptedId : (delta.lastAttemptedReached?.id ?? null),
    rangeDigest: delta.rangeDigest === undefined ? base.rangeDigest : delta.rangeDigest,
    rangeDigestEvents: base.rangeDigestEvents + BigInt(delta.rangeDigestIncrement ?? 0),
    destinationFingerprint:
      delta.destinationFingerprint === undefined ? base.destinationFingerprint : delta.destinationFingerprint,
    sentTotal: base.sentTotal + BigInt(delta.sent ?? 0),
    failedTotal: base.failedTotal + BigInt(delta.failed ?? 0),
    droppedTotal: base.droppedTotal + BigInt(delta.dropped ?? 0),
    quarantinedTotal: base.quarantinedTotal + BigInt(delta.quarantined ?? 0),
    replayedTotal: base.replayedTotal + BigInt(delta.replayed ?? 0),
    expiredTotal: base.expiredTotal + BigInt(delta.expired ?? 0),
  });
  const quarantine: FakeQuarantineRow[] = [];
  const isAfter = (r: AuditWebhookRow, c: { createdAt: Date; id: string }) =>
    r.createdAt.getTime() > c.createdAt.getTime() || (r.createdAt.getTime() === c.createdAt.getTime() && r.id > c.id);
  const atOrBefore = (r: AuditWebhookRow, c: { createdAt: Date; id: string }) =>
    r.createdAt.getTime() < c.createdAt.getTime() || (r.createdAt.getTime() === c.createdAt.getTime() && r.id <= c.id);
  const openTransactions = options.openTransactions ?? (() => ({ oldest: null, unreadable: 0 }));
  // The fake row set only holds committed rows, so the horizon the delivery
  // resolves is the only thing the eligibility check needs to know.
  const horizon = () =>
    resolveAuditWebhookSettledBefore({
      now,
      settleMilliseconds: securityAuditWebhookSettleMilliseconds,
      openTransactions: openTransactions(),
    });
  const eligible = (r: AuditWebhookRow) =>
    isAuditWebhookAction(r.action) && r.createdAt.getTime() <= horizon().getTime();
  const store: AuditWebhookStore = {
    loadState: async () => state,
    openTransactions: async () => openTransactions(),
    acquireLease: async (owner, at) => {
      if (state.lockOwner !== null && state.lockOwner !== owner) {
        const until = state.lockUntil;
        if (until !== null && until.getTime() > at.getTime()) return false;
      }
      state = {
        ...state,
        lockOwner: owner,
        lockUntil: new Date(at.getTime() + securityAuditWebhookLeaseMilliseconds),
      };
      return true;
    },
    commitState: async (owner, delta) => {
      if (options.rejectCommit === true || state.lockOwner !== owner) return false;
      state = applyDelta(state, delta);
      saves.push(state);
      return true;
    },
    releaseLease: async (owner) => {
      if (state.lockOwner === owner) state = { ...state, lockOwner: null, lockUntil: null };
    },
    recordKeyRotation: async (input) => {
      if (state.activeKeyId === input.keyId) return;
      rotations.push(input);
      state = {
        ...state,
        activeKeyId: input.keyId,
        keyRotatedAt: input.now,
        keyRotationsTotal: state.keyRotationsTotal + 1n,
      };
    },
    newestCursor: async (before) => {
      const list = rows.filter((r) => isAuditWebhookAction(r.action) && r.createdAt.getTime() <= before.getTime());
      const last = list[list.length - 1];
      return last === undefined ? null : { createdAt: last.createdAt, id: last.id };
    },
    findBatch: async (cursor, before, take) =>
      rows
        .filter((r) => r.createdAt.getTime() <= before.getTime() && eligible(r) && isAfter(r, cursor))
        .slice(0, take),
    countAfter: async (cursor) => rows.filter((r) => eligible(r) && isAfter(r, cursor)).length,
    quarantineRange: async (input) => {
      const key = `${input.from.id}..${input.to.id}`;
      if (quarantine.some((entry) => entry.key === key)) return;
      quarantine.push({
        id: `q${quarantine.length + 1}`,
        key,
        from: input.from,
        to: input.to,
        eventCount: input.eventCount,
        expiresAt: input.expiresAt,
        reason: input.reason,
        lastErrorCode: input.lastErrorCode,
        state: 'PENDING',
        replayAttempts: 0,
        replayedEvents: null,
        missingEvents: null,
      });
    },
    listPendingQuarantine: async (take) =>
      quarantine
        .filter((entry) => entry.state === 'PENDING')
        .slice(0, take)
        .map((entry) => ({
          id: entry.id,
          from: entry.from,
          to: entry.to,
          eventCount: entry.eventCount,
          expiresAt: entry.expiresAt,
        })),
    findQuarantineBatch: async (range, after, take) =>
      rows
        .filter((r) => eligible(r) && atOrBefore(r, range.to) && isAfter(r, after))
        .slice(0, take),
    markQuarantineAttempt: async (id) => {
      const entry = quarantine.find((candidate) => candidate.id === id);
      if (entry !== undefined) entry.replayAttempts += 1;
    },
    markQuarantineReplayed: async (id, replayedEvents) => {
      const entry = quarantine.find((candidate) => candidate.id === id);
      if (entry !== undefined) {
        entry.state = 'REPLAYED';
        entry.replayedEvents = replayedEvents;
        entry.missingEvents = 0;
      }
    },
    markQuarantineExpired: async (id, missingEvents) => {
      const entry = quarantine.find((candidate) => candidate.id === id);
      if (entry !== undefined) {
        entry.state = 'EXPIRED';
        entry.missingEvents = missingEvents;
      }
    },
    countQuarantine: async () => ({
      pending: quarantine.filter((entry) => entry.state === 'PENDING').length,
      expired: quarantine.filter((entry) => entry.state === 'EXPIRED').length,
    }),
  };
  return {
    store,
    saves,
    rotations,
    quarantine,
    rows,
    current: () => state,
    /** W3.43: pretend another tick owns the row right now. */
    setLease: (owner: string | null, until: Date | null) => {
      state = { ...state, lockOwner: owner, lockUntil: until };
    },
  };
}

function makeDelivery(config: AuditWebhookConfig, store: AuditWebhookStore, post: jest.Mock) {
  return new SecurityAuditWebhookDelivery(store, { load: async () => config } as never, post);
}

const enabledConfig: AuditWebhookConfig = {
  enabled: true,
  url: 'https://siem.internal.example/hook',
  secret: 's3cret',
  previousSecret: '',
  allowInsecureHttp: false,
  allowedTargets: 'siem.internal.example',
  // W3.23: a fresh activation timestamp; the anchor tests set their own.
  enabledSince: new Date('2026-10-12T09:00:00.000Z'),
};
const okPost = () => jest.fn<PostResult, [PostInput]>(async () => ({ ok: true as const }));

describe('audit webhook: kind filter and batch body', () => {
  it('exports only auth.* and security.* actions', () => {
    expect(isAuditWebhookAction('auth.login_failed')).toBe(true);
    expect(isAuditWebhookAction('security.mfa_secrets.reencrypted')).toBe(true);
    expect(isAuditWebhookAction('ticket.created')).toBe(false);
    expect(isAuditWebhookAction('authentication.foo')).toBe(false);
  });

  it('builds a stable JSON body with the audit row id per event', () => {
    const prepared = prepareAuditWebhookEvent(row(1));
    if (!prepared.ok) throw new Error(`row 1 must be exportable: ${prepared.code}`);
    const body = buildAuditWebhookBatch([prepared.event], now);
    const parsed = JSON.parse(body);
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.sentAt).toBe(now.toISOString());
    expect(parsed.events[0]).toMatchObject({
      id: 'row0001',
      action: 'auth.login_failed',
      entityId: 'user-1',
    });
  });

  it('signs timestamp.body with HMAC-SHA256 hex', () => {
    const body = '{"a":1}';
    const expected = createHmac('sha256', 'k').update('1700000000.{"a":1}').digest('hex');
    expect(signAuditWebhookBody('k', 1700000000, body)).toBe(expected);
  });
});

describe('audit webhook: url and poster', () => {
  const publicResolve = async () => [{ address: '93.184.216.34', family: 4 as const }];

  it('accepts http and https only, without credentials', () => {
    expect(isValidAuditWebhookUrl('https://siem.example/x')).toBe(true);
    expect(isValidAuditWebhookUrl('http://10.0.0.5:9000/in')).toBe(true);
    expect(isValidAuditWebhookUrl('ftp://x')).toBe(false);
    expect(isValidAuditWebhookUrl('https://user:pw@x')).toBe(false);
    expect(isValidAuditWebhookUrl('not a url')).toBe(false);
  });

  it('sends a request through Node lookup with the pinned address in all-answer mode', async () => {
    const server = http.createServer((_request, response) => {
      response.statusCode = 204;
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const bound = server.address();
    if (bound === null || typeof bound === 'string') {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      throw new Error('test server did not bind to a TCP address');
    }

    try {
      await expect(
        nodeAuditWebhookRequest({
          url: new URL(`http://pinned.test:${bound.port}/hook`),
          address: '127.0.0.1',
          family: 4,
          headers: { 'content-type': 'application/json' },
          body: '{}',
          timeoutMs: 1_000,
        }),
      ).resolves.toEqual({ status: 204 });
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it('posts signed headers to the pinned address and reduces failures to codes', async () => {
    const calls: AuditWebhookRequestInput[] = [];
    const poster = createAuditWebhookPoster({
      resolve: publicResolve,
      request: async (input) => {
        calls.push(input);
        return { status: 204 };
      },
    });
    const result = await poster({
      url: 'https://siem.example/hook',
      secret: 's3cret',
      body: '{}',
      now,
      targetPolicy: { allowInsecureHttp: false, allowedTargets: '' },
    });
    expect(result).toEqual({ ok: true });
    expect(calls[0].address).toBe('93.184.216.34');
    expect(calls[0].family).toBe(4);
    expect(calls[0].url.hostname).toBe('siem.example');
    expect(calls[0].headers['x-helpdesk-timestamp']).toBe(String(Math.floor(now.getTime() / 1000)));
    expect(calls[0].headers['x-helpdesk-signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
    // W3.45: the receiver picks the key by this id; it is the fingerprint of the
    // secret that signed the body, never the secret.
    expect(calls[0].headers['x-helpdesk-key-id']).toBe(auditWebhookKeyId('s3cret'));

    const statusPoster = (status: number) =>
      createAuditWebhookPoster({ resolve: publicResolve, request: async () => ({ status }) });
    expect(
      await statusPoster(302)({
        url: 'https://x.example/hook',
        secret: 's',
        body: '{}',
        now,
        targetPolicy: { allowInsecureHttp: false, allowedTargets: '' },
      }),
    ).toEqual({ ok: false, code: 'REDIRECT_REFUSED' });
    expect(
      await statusPoster(500)({
        url: 'https://x.example/hook',
        secret: 's',
        body: '{}',
        now,
        targetPolicy: { allowInsecureHttp: false, allowedTargets: '' },
      }),
    ).toEqual({ ok: false, code: 'HTTP_500' });

    const network = createAuditWebhookPoster({
      resolve: publicResolve,
      request: async () => {
        throw new TypeError('socket hang up');
      },
    });
    expect(
      await network({
        url: 'https://x.example/hook',
        secret: 's',
        body: '{}',
        now,
        targetPolicy: { allowInsecureHttp: false, allowedTargets: '' },
      }),
    ).toEqual({ ok: false, code: 'NETWORK' });

    const timeout = createAuditWebhookPoster({
      resolve: publicResolve,
      request: async () => {
        const error = new Error('timed out');
        error.name = 'AbortError';
        throw error;
      },
    });
    expect(
      await timeout({
        url: 'https://x.example/hook',
        secret: 's',
        body: '{}',
        now,
        targetPolicy: { allowInsecureHttp: false, allowedTargets: '' },
      }),
    ).toEqual({ ok: false, code: 'TIMEOUT' });

    const never = jest.fn(async () => ({ status: 200 }));
    const invalid = createAuditWebhookPoster({ resolve: publicResolve, request: never });
    expect(
      await invalid({
        url: 'ftp://x',
        secret: 's',
        body: '{}',
        now,
        targetPolicy: { allowInsecureHttp: false, allowedTargets: '' },
      }),
    ).toEqual({ ok: false, code: 'INVALID_URL' });
    // A target the policy refuses is never dialled at all.
    expect(
      await invalid({
        url: 'http://siem.example/hook',
        secret: 's',
        body: '{}',
        now,
        targetPolicy: { allowInsecureHttp: false, allowedTargets: '' },
      }),
    ).toEqual({ ok: false, code: 'INSECURE_HTTP' });
    expect(never).not.toHaveBeenCalled();
  });
});

describe('audit webhook: delivery tick', () => {
  it('hands the configured egress policy to the poster with every batch', async () => {
    const rows = [row(1)];
    const { store } = makeStore(rows, { cursor: auditWebhookEpochCursor });
    const post = okPost();
    await makeDelivery(
      { ...enabledConfig, allowInsecureHttp: true, allowedTargets: 'siem.internal.example, 10.0.0.0/8' },
      store,
      post,
    ).runTick(now);
    expect(post.mock.calls[0][0].targetPolicy).toEqual({
      allowInsecureHttp: true,
      allowedTargets: 'siem.internal.example, 10.0.0.0/8',
    });
  });

  it('shows a blocked target as a failed delivery with its code, without dropping rows', async () => {
    const rows = [row(1), row(2)];
    const { store, current } = makeStore(rows, { cursor: auditWebhookEpochCursor });
    const post = jest.fn<PostResult, [PostInput]>(async () => ({ ok: false as const, code: 'BLOCKED_TARGET' }));
    const result = await makeDelivery(enabledConfig, store, post).runTick(now);
    expect(result).toEqual({ status: 'failed', code: 'BLOCKED_TARGET', dropped: 0 });
    expect(current()).toMatchObject({ pendingSince: now, lastErrorCode: 'BLOCKED_TARGET' });
    expect(current().cursor).toEqual(auditWebhookEpochCursor);
  });

  it('does nothing and parks the cursor on the newest row while disabled (no backfill)', async () => {
    const rows = [row(1), row(2)];
    const { store, current } = makeStore(rows);
    const post = okPost();
    const result = await makeDelivery({ ...enabledConfig, enabled: false }, store, post).runTick(now);
    expect(result).toEqual({ status: 'disabled' });
    expect(post).not.toHaveBeenCalled();
    expect(current().cursor).toEqual({
      createdAt: rows[1].createdAt,
      id: rows[1].id,
    });
  });

  it('sends rows in order, advances the cursor and counts them', async () => {
    const rows = [row(1), row(2), row(3, 'ticket.created'), row(4, 'security.mfa_secrets.reencrypted')];
    const { store, current } = makeStore(rows, {
      cursor: auditWebhookEpochCursor,
    });
    const post = okPost();
    const result = await makeDelivery(enabledConfig, store, post).runTick(now);
    expect(result).toEqual({ status: 'sent', events: 3 });
    const body = JSON.parse(post.mock.calls[0][0].body);
    expect(body.events.map((e: { id: string }) => e.id)).toEqual(['row0001', 'row0002', 'row0004']);
    expect(current()).toMatchObject({
      sentTotal: 3n,
      pendingSince: null,
      lastErrorCode: null,
    });
    expect(current().cursor).toEqual({
      createdAt: rows[3].createdAt,
      id: rows[3].id,
    });
  });

  it('keeps the cursor on failure, starts a streak and retries the same batch next tick', async () => {
    const rows = [row(1)];
    const { store, current } = makeStore(rows, {
      cursor: auditWebhookEpochCursor,
    });
    const post = jest.fn<PostResult, [PostInput]>(async () => ({
      ok: false as const,
      code: 'HTTP_503',
    }));
    const delivery = makeDelivery(enabledConfig, store, post);
    expect(await delivery.runTick(now)).toEqual({
      status: 'failed',
      code: 'HTTP_503',
      dropped: 0,
    });
    expect(current()).toMatchObject({
      pendingSince: now,
      failedTotal: 1n,
      lastErrorCode: 'HTTP_503',
    });
    expect(current().cursor).toEqual(auditWebhookEpochCursor);

    post.mockImplementationOnce(async () => ({ ok: true as const }));
    const later = new Date(now.getTime() + 60_000);
    expect(await delivery.runTick(later)).toEqual({
      status: 'sent',
      events: 1,
    });
    expect(current()).toMatchObject({
      pendingSince: null,
      lastErrorCode: null,
    });
    expect(JSON.parse(post.mock.calls[1][0].body).events).toEqual(JSON.parse(post.mock.calls[0][0].body).events);
  });

  it('after 24 h of failure quarantines the range, counts it and jumps the cursor', async () => {
    const rows = [row(1), row(2), row(3)];
    const { store, current, quarantine } = makeStore(rows, {
      cursor: auditWebhookEpochCursor,
      pendingSince: new Date(now.getTime() - securityAuditWebhookGiveUpMilliseconds),
    });
    const post = jest.fn<PostResult, [PostInput]>(async () => ({
      ok: false as const,
      code: 'TIMEOUT',
    }));
    const result = await makeDelivery(enabledConfig, store, post).runTick(now);
    expect(result).toEqual({ status: 'failed', code: 'TIMEOUT', dropped: 3 });
    expect(current()).toMatchObject({
      pendingSince: null,
      droppedTotal: 3n,
      failedTotal: 1n,
      quarantinedTotal: 1n,
    });
    // W3.22: the range is written down; the counter is no longer the only trace.
    expect(quarantine).toHaveLength(1);
    expect(quarantine[0]).toMatchObject({
      from: auditWebhookEpochCursor,
      to: { createdAt: rows[2].createdAt, id: rows[2].id },
      eventCount: 3,
      state: 'PENDING',
    });
    expect(quarantine[0].expiresAt.getTime()).toBe(
      now.getTime() + securityAuditWebhookQuarantineRetentionMilliseconds,
    );
    expect(current().cursor).toEqual({
      createdAt: rows[2].createdAt,
      id: rows[2].id,
    });
  });

  it('replays the quarantined range once the receiver answers again', async () => {
    const rows = [row(1), row(2), row(3)];
    const { store, current, quarantine } = makeStore(rows, {
      cursor: auditWebhookEpochCursor,
      pendingSince: new Date(now.getTime() - securityAuditWebhookGiveUpMilliseconds),
    });
    const post = jest.fn<PostResult, [PostInput]>(async () => ({
      ok: false as const,
      code: 'HTTP_503',
    }));
    await makeDelivery(enabledConfig, store, post).runTick(now);
    expect(quarantine[0].state).toBe('PENDING');

    post.mockImplementation(async () => ({ ok: true as const }));
    const later = new Date(now.getTime() + 2 * 60_000);
    const result = await makeDelivery(enabledConfig, store, post).runTick(later);
    expect(result).toEqual({ status: 'sent', events: 3 });
    expect(quarantine[0]).toMatchObject({ state: 'REPLAYED', replayedEvents: 3, missingEvents: 0 });
    expect(current()).toMatchObject({ replayedTotal: 1n });
    expect(current().replayedTotal).toBe(1n);
    // The replayed batch carries the original events, not a marker.
    const replayed = JSON.parse(post.mock.calls[post.mock.calls.length - 1][0].body);
    expect(replayed.events.map((event: { id: string }) => event.id)).toEqual(['row0001', 'row0002', 'row0003']);
  });

  it('keeps the range pending when the replay also fails, recording the attempt', async () => {
    const rows = [row(1), row(2)];
    const { store, quarantine } = makeStore(rows, {
      cursor: auditWebhookEpochCursor,
      pendingSince: new Date(now.getTime() - securityAuditWebhookGiveUpMilliseconds),
    });
    const post = jest.fn<PostResult, [PostInput]>(async () => ({
      ok: false as const,
      code: 'HTTP_503',
    }));
    await makeDelivery(enabledConfig, store, post).runTick(now);
    const later = new Date(now.getTime() + 60_000);
    await makeDelivery(enabledConfig, store, post).runTick(later);
    expect(quarantine[0].state).toBe('PENDING');
    expect(quarantine[0].replayAttempts).toBe(1);
  });

  it('expires a range past its retention with the number of events that could not be replayed', async () => {
    const rows = [row(1), row(2)];
    const { store, current, quarantine } = makeStore(rows, {
      cursor: auditWebhookEpochCursor,
      pendingSince: new Date(now.getTime() - securityAuditWebhookGiveUpMilliseconds),
    });
    const post = jest.fn<PostResult, [PostInput]>(async () => ({
      ok: false as const,
      code: 'TIMEOUT',
    }));
    await makeDelivery(enabledConfig, store, post).runTick(now);

    // Thirty days later the retention boundary has passed: nothing is sent and
    // the gap is recorded instead of being silently forgotten.
    const muchLater = new Date(now.getTime() + securityAuditWebhookQuarantineRetentionMilliseconds + 1);
    const ok = okPost();
    await makeDelivery(enabledConfig, store, ok).runTick(muchLater);
    expect(ok).not.toHaveBeenCalled();
    expect(quarantine[0]).toMatchObject({ state: 'EXPIRED', missingEvents: 2 });
    expect(current().expiredTotal).toBe(1n);
  });

  it('expires a range whose audit rows are gone, and says how many are missing', async () => {
    const rows = [row(1), row(2), row(3)];
    const { store, current, quarantine, rows: sourceRows } = makeStore(rows, {
      cursor: auditWebhookEpochCursor,
      pendingSince: new Date(now.getTime() - securityAuditWebhookGiveUpMilliseconds),
    });
    const post = jest.fn<PostResult, [PostInput]>(async () => ({
      ok: false as const,
      code: 'TIMEOUT',
    }));
    await makeDelivery(enabledConfig, store, post).runTick(now);
    // Retention of the audit table removed two of the three rows.
    sourceRows.splice(1, 2);

    const ok = okPost();
    const later = new Date(now.getTime() + 60_000);
    await makeDelivery(enabledConfig, store, ok).runTick(later);
    expect(quarantine[0]).toMatchObject({ state: 'EXPIRED', missingEvents: 2 });
    expect(current().expiredTotal).toBe(1n);
  });

  it('stops after a failure so a broken endpoint is not hammered within one tick', async () => {
    const rows = Array.from({ length: securityAuditWebhookBatchSize * 2 }, (_, i) => row(i + 1));
    const { store } = makeStore(rows, { cursor: auditWebhookEpochCursor });
    const post = jest.fn<PostResult, [PostInput]>(async () => ({
      ok: false as const,
      code: 'HTTP_500',
    }));
    await makeDelivery(enabledConfig, store, post).runTick(now);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('exports the events written between the activation and the first tick (W3.23)', async () => {
    // The operator confirmed the switch at 09:55; the first tick runs at 10:00.
    // The old anchor ("newest settled row at tick time") lost that whole window.
    const activatedAt = new Date('2026-10-12T09:55:00.000Z');
    const rows = [
      row(1, 'auth.login_failed', new Date('2026-10-12T09:50:00.000Z')),
      row(2, 'auth.login_failed', new Date('2026-10-12T09:56:00.000Z')),
      row(3, 'security.mfa_secrets.reencrypted', new Date('2026-10-12T09:57:30.000Z')),
    ];
    const { store, current } = makeStore(rows);
    const post = okPost();
    const result = await makeDelivery({ ...enabledConfig, enabledSince: activatedAt }, store, post).runTick(now);
    expect(result).toEqual({ status: 'sent', events: 2 });
    const body = JSON.parse(post.mock.calls[0][0].body);
    expect(body.events.map((event: { id: string }) => event.id)).toEqual(['row0002', 'row0003']);
    // The cursor lands on the last exported row, so the next tick continues there.
    expect(current().cursor).toEqual({ createdAt: rows[2].createdAt, id: rows[2].id });
  });

  it('keeps the activation window across a worker restart and a late tick', async () => {
    const activatedAt = new Date('2026-10-12T09:00:00.000Z');
    const rows = [
      row(1, 'auth.login_failed', new Date('2026-10-12T08:59:00.000Z')),
      row(2, 'auth.login_failed', new Date('2026-10-12T09:30:00.000Z')),
    ];
    const { store } = makeStore(rows);
    const post = okPost();
    // Nothing about the state survived except what the database holds: the
    // cursor is still null and the watermark comes from the settings row.
    const lateTick = new Date('2026-10-12T10:00:00.000Z');
    expect(
      await makeDelivery({ ...enabledConfig, enabledSince: activatedAt }, store, post).runTick(lateTick),
    ).toEqual({ status: 'sent', events: 1 });
    const body = JSON.parse(post.mock.calls[0][0].body);
    expect(body.events.map((event: { id: string }) => event.id)).toEqual(['row0002']);
  });

  it('falls back to the settle window when the activation time is unknown', async () => {
    // An installation without the settings row cannot say when the switch was
    // written; the old behaviour is the honest default and is not silent.
    const rows = [row(1)];
    const { store } = makeStore(rows);
    const post = okPost();
    expect(
      await makeDelivery({ ...enabledConfig, enabledSince: null }, store, post).runTick(now),
    ).toEqual({ status: 'idle' });
    expect(post).not.toHaveBeenCalled();
  });

  it('skips rows that are not yet settled', async () => {
    const fresh = row(1, 'auth.login_failed', new Date(now.getTime() - 1_000));
    const { store } = makeStore([fresh], { cursor: auditWebhookEpochCursor });
    const post = okPost();
    expect(await makeDelivery(enabledConfig, store, post).runTick(now)).toEqual({ status: 'idle' });
    expect(post).not.toHaveBeenCalled();
  });
});

describe('audit webhook: config loader carries the activation watermark (W3.23)', () => {
  function makeLoader(row: { value: unknown; updatedAt: Date } | null) {
    const settings = {
      getSetting: jest.fn(async (key: string) =>
        key === settingKeys.privateSecurityAuditWebhookUrl ? 'https://siem.example/hook' : null,
      ),
      getSecretForInternalUse: jest.fn(async () => 's3cret'),
    };
    const prisma = { appSetting: { findUnique: jest.fn(async () => row) } };
    return new SecurityAuditWebhookConfigLoader(settings as never, prisma as never);
  }

  it('reads the watermark from the enabled setting row itself', async () => {
    const updatedAt = new Date('2026-10-12T09:55:00.000Z');
    const config = await makeLoader({ value: true, updatedAt }).load();
    expect(config.enabled).toBe(true);
    // The setting row's `updatedAt` commits with the value, so the watermark
    // survives a restart without another place to keep it.
    expect(config.enabledSince).toEqual(updatedAt);
  });

  it('has no watermark while the switch is off', async () => {
    const config = await makeLoader({ value: false, updatedAt: new Date() }).load();
    expect(config.enabled).toBe(false);
    expect(config.enabledSince).toBeNull();
  });

  it('has no watermark when the row does not exist yet', async () => {
    const config = await makeLoader(null).load();
    expect(config).toMatchObject({ enabled: false, enabledSince: null });
  });
});

describe('audit webhook: settings', () => {
  const byKey = (key: string) => securityAuditWebhookSettings.find((definition) => definition.key === key);

  it('keeps the export off by default and requires a URL and a secret before it can be on', () => {
    const enabled = byKey(settingKeys.privateSecurityAuditWebhookEnabled);
    expect(enabled).toMatchObject({ defaultValue: false });
    expect(enabled?.requires).toEqual(
      expect.arrayContaining([
        { key: settingKeys.privateSecurityAuditWebhookUrl, notEmpty: true },
        { key: settingKeys.privateSecurityAuditWebhookSecret, isSet: true },
      ]),
    );
  });

  it('rejects credentials, non-http schemes and oversize URLs', () => {
    const assertValue = byKey(settingKeys.privateSecurityAuditWebhookUrl)?.assertValue;
    expect(assertValue).toBeDefined();
    expect(() => assertValue?.('')).not.toThrow();
    expect(() => assertValue?.('https://siem.example/hook')).not.toThrow();
    expect(() => assertValue?.('ftp://siem.example/hook')).toThrow();
    expect(() => assertValue?.('https://user:pw@siem.example/hook')).toThrow();
    expect(() => assertValue?.(`https://x.example/${'a'.repeat(2100)}`)).toThrow();
  });
});

/*
  W3.43 (`BA-security-audit-webhook-05`): the tick is a lease holder now, so the
  tests here are about who may write - not about what is written. The acceptance
  criterion of the finding is "two parallel ticks have one owner, or a conflict
  with no cursor regression and no lost counters".
*/
describe('audit webhook: one owning tick (W3.43)', () => {
  it('does nothing at all when another tick holds the lease', async () => {
    const rows = [row(1), row(2)];
    const fake = makeStore(rows, { cursor: auditWebhookEpochCursor });
    fake.setLease('another-tick', new Date(now.getTime() + 60_000));
    const post = okPost();

    const result = await makeDelivery(enabledConfig, fake.store, post).runTick(now);

    expect(result).toEqual({ status: 'busy' });
    expect(post).not.toHaveBeenCalled();
    expect(fake.saves).toEqual([]);
    expect(fake.current().lockOwner).toBe('another-tick');
  });

  it('takes over a lease whose TTL has run out', async () => {
    const rows = [row(1)];
    const fake = makeStore(rows, { cursor: auditWebhookEpochCursor });
    fake.setLease('stalled-tick', new Date(now.getTime() - 1));
    const post = okPost();

    const result = await makeDelivery(enabledConfig, fake.store, post).runTick(now);

    expect(result).toEqual({ status: 'sent', events: 1 });
    // Its own lease, given back at the end of the tick.
    expect(fake.current().lockOwner).toBeNull();
  });

  it('drops the result of a tick that lost the lease while it worked', async () => {
    const rows = [row(1), row(2)];
    const fake = makeStore(rows, { cursor: auditWebhookEpochCursor }, { rejectCommit: true });
    const post = okPost();

    const result = await makeDelivery(enabledConfig, fake.store, post).runTick(now);

    expect(result).toEqual({ status: 'conflict' });
    // The rows went out, but nothing was committed - no cursor, no counters.
    expect(post).toHaveBeenCalledTimes(1);
    expect(fake.current().cursor).toEqual(auditWebhookEpochCursor);
    expect(fake.current().sentTotal).toBe(0n);
  });

  it('adds the counters of two sequential ticks instead of overwriting them', async () => {
    const rows = [row(1), row(2)];
    const fake = makeStore(rows, { cursor: auditWebhookEpochCursor });
    const first = okPost();
    await makeDelivery(enabledConfig, fake.store, first).runTick(now);
    const second = okPost();
    await makeDelivery(enabledConfig, fake.store, second).runTick(new Date(now.getTime() + 1_000));

    expect(fake.current().sentTotal).toBe(2n);
    expect(fake.current().cursor).toEqual({ createdAt: rows[1].createdAt, id: rows[1].id });
  });

  it('never moves the cursor backwards when the rows it pointed at are gone', async () => {
    // Retention deleted the rows behind the cursor; the disabled branch computes
    // "newest settled row" as null and would have rewound the cursor to the
    // epoch, re-sending everything the export had already delivered.
    const state = {
      cursor: { createdAt: new Date(now.getTime() - 120_000), id: 'row-kept' },
      sentTotal: 5n,
    };
    const fake = makeStore([], state);
    const post = okPost();

    const result = await makeDelivery(
      { ...enabledConfig, enabled: false },
      fake.store,
      post,
    ).runTick(now);

    expect(result).toEqual({ status: 'disabled' });
    expect(fake.current().cursor).toEqual(state.cursor);
  });
});

/*
  W3.44 (`BA-security-audit-webhook-06`): a tick that cannot do its work must say
  so durably and leave through the processor as a failed job. These tests pin the
  durable half; the processor spec pins the re-throw.
*/
describe('audit webhook: infrastructure failures are not swallowed (W3.44)', () => {
  const failingLoader = (error: unknown) =>
    ({ load: async () => Promise.reject(error) }) as never;

  it('records a settings failure and still fails the tick', async () => {
    const fake = makeStore([row(1)], { cursor: auditWebhookEpochCursor });
    const subject = new SecurityAuditWebhookDelivery(
      fake.store,
      failingLoader(new Error('settings table is gone')),
      okPost() as never,
    );

    await expect(subject.runTick(now)).rejects.toMatchObject({ code: 'TICK_SETTINGS_ERROR' });

    expect(fake.current()).toMatchObject({
      failedTotal: 1n,
      pendingSince: now,
      lastErrorCode: 'TICK_SETTINGS_ERROR',
      sentTotal: 0n,
    });
    expect(fake.current().cursor).toEqual(auditWebhookEpochCursor);
    expect(fake.current().lockOwner).toBeNull();
  });

  it('records a state-database failure that happens after the lease', async () => {
    const unreachable = Object.assign(new Error('connection reset'), {
      name: 'PrismaClientKnownRequestError',
      code: 'P1001',
    });
    const fake = makeStore([row(1)], { cursor: auditWebhookEpochCursor }, {
      openTransactions: () => {
        throw unreachable;
      },
    });
    const subject = new SecurityAuditWebhookDelivery(
      fake.store,
      { load: async () => enabledConfig } as never,
      okPost() as never,
    );

    await expect(subject.runTick(now)).rejects.toMatchObject({ code: 'TICK_STATE_DB_ERROR' });
    expect(fake.current()).toMatchObject({
      failedTotal: 1n,
      lastErrorCode: 'TICK_STATE_DB_ERROR',
    });
    expect(fake.current().lockOwner).toBeNull();
  });

  it('fails without writing anything when the state row cannot be read at all', async () => {
    const unreachable = Object.assign(new Error('cannot reach database'), {
      name: 'PrismaClientInitializationError',
    });
    const fake = makeStore([], {});
    fake.store.loadState = async () => Promise.reject(unreachable);
    const subject = new SecurityAuditWebhookDelivery(
      fake.store,
      { load: async () => enabledConfig } as never,
      okPost() as never,
    );

    await expect(subject.runTick(now)).rejects.toMatchObject({ code: 'TICK_STATE_DB_ERROR' });
    expect(fake.saves).toEqual([]);
  });

  it('does not lose the original failure when the state write also fails', async () => {
    const fake = makeStore([row(1)], { cursor: auditWebhookEpochCursor });
    const subject = new SecurityAuditWebhookDelivery(
      fake.store,
      failingLoader(new Error('settings down')),
      okPost() as never,
    );
    fake.store.commitState = async () => Promise.reject(new Error('state write failed'));

    await expect(subject.runTick(now)).rejects.toMatchObject({ code: 'TICK_SETTINGS_ERROR' });
    expect(fake.current().lockOwner).toBeNull();
  });
});

/*
  W3.45 (`BA-security-audit-webhook-07`): the key the export signs with is
  recorded once per change, and a receiver that still trusts the old key does not
  turn a rotation into a failed streak.
*/
describe('audit webhook: key epoch and rotation grace (W3.45)', () => {
  it('records the key it signs with, once', async () => {
    const fake = makeStore([row(1)], { cursor: auditWebhookEpochCursor });
    await makeDelivery(enabledConfig, fake.store, okPost()).runTick(now);
    expect(fake.rotations).toHaveLength(1);
    expect(fake.rotations[0]).toMatchObject({
      keyId: auditWebhookKeyId(enabledConfig.secret),
      previousKeyId: null,
      graceKeyPresent: false,
    });
    expect(fake.current().activeKeyId).toBe(auditWebhookKeyId(enabledConfig.secret));
    expect(fake.current().keyRotationsTotal).toBe(1n);

    // The next tick sees the same key: nothing is recorded again.
    await makeDelivery(enabledConfig, fake.store, okPost()).runTick(
      new Date(now.getTime() + 60_000),
    );
    expect(fake.rotations).toHaveLength(1);
    expect(fake.current().keyRotationsTotal).toBe(1n);
  });

  it('records a rotation when the secret changes, with the id it replaced', async () => {
    const fake = makeStore([row(1)], { cursor: auditWebhookEpochCursor });
    await makeDelivery(enabledConfig, fake.store, okPost()).runTick(now);
    const rotated = { ...enabledConfig, secret: 'rotated-secret-value' };
    fake.rows.push(row(2));
    await makeDelivery(rotated, fake.store, okPost()).runTick(new Date(now.getTime() + 60_000));

    expect(fake.rotations).toHaveLength(2);
    expect(fake.rotations[1]).toMatchObject({
      keyId: auditWebhookKeyId('rotated-secret-value'),
      previousKeyId: auditWebhookKeyId(enabledConfig.secret),
    });
    expect(fake.current().keyRotationsTotal).toBe(2n);
    expect(fake.current().keyRotatedAt).toEqual(new Date(now.getTime() + 60_000));
  });

  it('waits for the first signed batch before it claims a new key', async () => {
    const fake = makeStore([row(1)], { cursor: auditWebhookEpochCursor });
    await makeDelivery(enabledConfig, fake.store, okPost()).runTick(now);

    const rotated = { ...enabledConfig, secret: 'rotated-secret-value' };
    const idle = await makeDelivery(rotated, fake.store, okPost()).runTick(
      new Date(now.getTime() + 60_000),
    );

    // Nothing was signed, so the state row keeps the last key that actually
    // signed something; the rotation is recorded by the next tick that sends.
    expect(idle).toEqual({ status: 'idle' });
    expect(fake.rotations).toHaveLength(1);
    expect(fake.current().activeKeyId).toBe(auditWebhookKeyId(enabledConfig.secret));
  });

  it('does not record a rotation while the export is off', async () => {
    const fake = makeStore([row(1)], { cursor: auditWebhookEpochCursor });
    await makeDelivery({ ...enabledConfig, enabled: false }, fake.store, okPost()).runTick(now);
    expect(fake.rotations).toEqual([]);
    expect(fake.current().activeKeyId).toBeNull();
  });

  it('falls back to the previous key when the endpoint rejects the new one', async () => {
    const grace = { ...enabledConfig, secret: 'new-key-value', previousSecret: 'old-key-value' };
    const fake = makeStore([row(1), row(2)], { cursor: auditWebhookEpochCursor });
    const post = jest.fn<PostResult, [PostInput]>(async (input) =>
      input.secret === 'new-key-value' ? { ok: false as const, code: 'HTTP_401' } : { ok: true as const },
    );
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const result = await makeDelivery(grace, fake.store, post).runTick(now);
      expect(result).toEqual({ status: 'sent', events: 2 });
      expect(post).toHaveBeenCalledTimes(2);
      expect(post.mock.calls[1][0].secret).toBe('old-key-value');
      expect(warn.mock.calls.map((call) => String(call[0])).join('\n')).toContain(
        'security_audit_webhook_key_grace_used',
      );
      expect(fake.current().sentTotal).toBe(2n);
      expect(fake.current().failedTotal).toBe(0n);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not fall back for a failure that is not about the key', async () => {
    const grace = { ...enabledConfig, secret: 'new-key-value', previousSecret: 'old-key-value' };
    const fake = makeStore([row(1)], { cursor: auditWebhookEpochCursor });
    const post = okPost();
    post.mockResolvedValue({ ok: false, code: 'HTTP_503' } as never);

    const result = await makeDelivery(grace, fake.store, post).runTick(now);

    expect(result).toEqual({ status: 'failed', code: 'HTTP_503', dropped: 0 });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('fails without a previous key instead of retrying the same secret', async () => {
    const fake = makeStore([row(1)], { cursor: auditWebhookEpochCursor });
    const post = okPost();
    post.mockResolvedValue({ ok: false, code: 'HTTP_401' } as never);

    const result = await makeDelivery(enabledConfig, fake.store, post).runTick(now);

    expect(result).toEqual({ status: 'failed', code: 'HTTP_401', dropped: 0 });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('keeps the backlog when the key rotates: the cursor does not move', async () => {
    const fake = makeStore([row(1), row(2)], { cursor: auditWebhookEpochCursor });
    await makeDelivery(enabledConfig, fake.store, okPost()).runTick(now);
    const cursorBefore = fake.current().cursor;
    fake.rows.push(row(3));

    const rotated = { ...enabledConfig, secret: generateAuditWebhookSecret() };
    const failing = okPost();
    failing.mockResolvedValue({ ok: false, code: 'TIMEOUT' } as never);
    const result = await makeDelivery(rotated, fake.store, failing).runTick(
      new Date(now.getTime() + 60_000),
    );

    expect(result).toEqual({ status: 'failed', code: 'TIMEOUT', dropped: 0 });
    expect(fake.current().cursor).toEqual(cursorBefore);
    expect(fake.current().keyRotationsTotal).toBe(2n);
  });
});

/*
  W3.46 (`BA-security-audit-webhook-08`): the outbound contract inside a real
  tick - what leaves, what is redacted, and what is quarantined instead of
  skipped.
*/
describe('audit webhook: outbound payload contract (W3.46)', () => {
  it('quarantines a row the contract refuses and keeps exporting around it', async () => {
    const fake = makeStore(
      [
        row(1),
        { ...row(2), action: 'auth.w346_unknown' },
        row(3),
      ],
      { cursor: auditWebhookEpochCursor },
    );
    const post = okPost();

    const result = await makeDelivery(enabledConfig, fake.store, post).runTick(now);

    expect(result).toEqual({ status: 'sent', events: 2 });
    // One post for the row before the refused one, one for the row after it - the
    // tick that writes the range must not replay it and send those rows again.
    expect(post).toHaveBeenCalledTimes(2);
    const deliveredIds = post.mock.calls.flatMap((call) =>
      (JSON.parse(call[0].body) as { events: { id: string }[] }).events.map((event) => event.id),
    );
    expect(deliveredIds).toEqual(['row0001', 'row0003']);
    // The bad row is a durable, named range - not a silent skip and not a retry
    // that would block the stream forever.
    expect(fake.quarantine).toHaveLength(1);
    expect(fake.quarantine[0]).toMatchObject({
      key: 'row0002..row0002',
      eventCount: 1,
      reason: securityAuditWebhookPayloadQuarantineReason,
      lastErrorCode: 'PAYLOAD_SCHEMA_UNKNOWN',
    });
    // The range the tick just wrote is not replayed by the same tick: it would
    // find nothing behind the refused row and terminally expire the range it just
    // created.
    expect(fake.quarantine[0].state).toBe('PENDING');
    expect(fake.quarantine[0].missingEvents).toBeNull();
    expect(fake.current().droppedTotal).toBe(1n);
    expect(fake.current().quarantinedTotal).toBe(1n);
    // The cursor moved past it: only the exported rows are behind.
    expect(fake.current().cursor).toMatchObject({ id: 'row0003' });
  });

  it('redacts a secret-looking value and still sends the event', async () => {
    const calls: PostInput[] = [];
    const post = jest.fn<PostResult, [PostInput]>(async (input) => {
      calls.push(input);
      return { ok: true as const };
    });
    const fake = makeStore(
      [
        {
          ...row(1),
          // `provider` is inside the action's schema; the token inside it is not
          // allowed to leave, which is exactly the case the redaction exists for.
          metadata: { reason: 'x', provider: { token: 'secret-token' } },
        },
      ],
      { cursor: auditWebhookEpochCursor },
    );
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const result = await makeDelivery(enabledConfig, fake.store, post).runTick(now);
      expect(result).toEqual({ status: 'sent', events: 1 });
      expect(calls[0].body).toContain('[REDACTED]');
      expect(calls[0].body).not.toContain('secret-token');
      expect(warn.mock.calls.map((call) => String(call[0])).join('\n')).toContain(
        'security_audit_webhook_payload_redacted',
      );
      // A redacted event is still delivered, so the cursor moved.
      expect(fake.current().cursor).toMatchObject({ id: 'row0001' });
    } finally {
      warn.mockRestore();
    }
  });

  it('splits the body before the byte budget instead of posting one huge batch', async () => {
    const big = { reason: 'x'.repeat(7_400) };
    const rows = Array.from({ length: 90 }, (_unused, index) => ({
      ...row(index + 1),
      metadata: big,
    }));
    const fake = makeStore(rows, { cursor: auditWebhookEpochCursor });
    const sizes: number[] = [];
    const post = jest.fn<PostResult, [PostInput]>(async (input) => {
      sizes.push(Buffer.byteLength(input.body, 'utf8'));
      return { ok: true as const };
    });

    const result = await makeDelivery(enabledConfig, fake.store, post).runTick(now);

    expect(result.status).toBe('sent');
    expect(sizes.length).toBeGreaterThan(1);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(securityAuditWebhookPayloadLimits.maxBatchBytes);
    // Every row still left, across the batches.
    expect(fake.current().sentTotal).toBe(BigInt(rows.length));
  });
});
