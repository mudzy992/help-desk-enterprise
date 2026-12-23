import { Logger, type HttpException } from '@nestjs/common';
import type Redis from 'ioredis';
import {
  createGlobalHttpRateLimitUnavailableException,
  createMemoryGlobalHttpRateLimitStore,
  createRedisGlobalHttpRateLimitStore,
  globalHttpRateLimitClientFingerprint,
  globalHttpRateLimitWindowKey,
  healthHttpRateLimitWindowKey,
  GlobalHttpRateLimiter,
  resolveGlobalHttpRateLimitWindow,
  resolveHealthHttpRateLimitWindow,
  type GlobalHttpRateLimitStore,
  type GlobalHttpRateLimitStoreOptions,
} from './global-http-rate-limit';
import {
  defaultGlobalHttpRateLimitConfiguration,
  globalHttpRateLimitCardinality,
  type GlobalHttpRateLimitConfiguration,
} from './global-http-rate-limit.configuration';

const testSecret = Buffer.from('global-http-rate-limit-test-secret');
const fixedNow = 1_700_000_000_000;

function configuration(
  overrides: Partial<GlobalHttpRateLimitConfiguration> = {},
): GlobalHttpRateLimitConfiguration {
  return {
    ...defaultGlobalHttpRateLimitConfiguration,
    requestsPerWindow: 3,
    windowSeconds: 60,
    keySecret: testSecret,
    ...overrides,
  };
}

function hitOptions(
  overrides: Partial<GlobalHttpRateLimitStoreOptions> = {},
): GlobalHttpRateLimitStoreOptions {
  return {
    expiresAtMs: fixedNow + 62_000,
    ttlSeconds: 62,
    maximumTrackedClients:
      globalHttpRateLimitCardinality.maximumTrackedClientsPerRedisWindow,
    maximumCount: 4,
    ...overrides,
  };
}

function createFakeRedis(input: { fail?: boolean } = {}): {
  readonly redis: Redis;
  readonly eval: jest.Mock;
  readonly hashes: Map<string, Map<string, number>>;
  readonly setFail: (fail: boolean) => void;
} {
  const state = { fail: input.fail === true };
  const hashes = new Map<string, Map<string, number>>();
  const evalScript = jest.fn(
    async (
      _script: string,
      keyCount: number,
      key: string,
      client: string,
      overflow: string,
      maximumClients: string,
      maximumCount: string,
      _ttlSeconds: string,
    ) => {
      if (state.fail) throw new Error('redis down');
      if (keyCount !== 1) throw new Error('unexpected key count');
      const hash = hashes.get(key) ?? new Map<string, number>();
      hashes.set(key, hash);
      const limit = Number(maximumClients);
      const cap = Number(maximumCount);
      const trackedClients = hash.size - (hash.has(overflow) ? 1 : 0);
      const overflowed = !hash.has(client) && trackedClients >= limit;
      const field = overflowed ? overflow : client;
      const current = hash.get(field) ?? 0;
      const count = Math.min(current + 1, cap);
      hash.set(field, count);
      return [count, overflowed ? 1 : 0];
    },
  );
  return {
    redis: { eval: evalScript } as unknown as Redis,
    eval: evalScript,
    hashes,
    setFail: (fail) => {
      state.fail = fail;
    },
  };
}

const status = (error: unknown): number | undefined =>
  (error as HttpException | undefined)?.getStatus?.();

describe('GlobalHttpRateLimiter (W1.16, BA-xcut-22)', () => {
  let dateNow: jest.SpyInstance<number, []>;
  let degradedWarning: jest.SpyInstance;

  beforeEach(() => {
    dateNow = jest.spyOn(Date, 'now').mockReturnValue(fixedNow);
    degradedWarning = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('allows the configured fixed-window budget and refuses the next request', async () => {
    const limiter = new GlobalHttpRateLimiter(undefined, configuration());
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(limiter.consume('203.0.113.10')).resolves.toEqual({
        allowed: true,
      });
    }
    await expect(limiter.consume('203.0.113.10')).resolves.toMatchObject({
      allowed: false,
      retryAfterSeconds: expect.any(Number),
    });
    expect(limiter.storeState()).toBe('process_local');
  });

  it('keeps independent source addresses in separate HMAC fields', async () => {
    const limiter = new GlobalHttpRateLimiter(undefined, configuration());
    await expect(limiter.consume('203.0.113.10')).resolves.toMatchObject({
      allowed: true,
    });
    await expect(limiter.consume('203.0.113.11')).resolves.toMatchObject({
      allowed: true,
    });
    await expect(limiter.consume('203.0.113.10')).resolves.toMatchObject({
      allowed: true,
    });
  });

  it('derives purpose-separated HMAC fingerprints without retaining the address', () => {
    const first = globalHttpRateLimitClientFingerprint(
      '203.0.113.12',
      testSecret,
    );
    const otherSecret = globalHttpRateLimitClientFingerprint(
      '203.0.113.12',
      Buffer.from('a-different-rate-limit-key'),
    );
    expect(first).toMatch(/^[0-9a-f]{64}$/u);
    expect(first).not.toContain('203.0.113.12');
    expect(first).not.toBe(otherSecret);
    expect(
      globalHttpRateLimitClientFingerprint(' 203.0.113.12 ', testSecret),
    ).toBe(first);
  });

  it('uses one shared Redis hash per aligned window and returns the remaining retry time', () => {
    const current = resolveGlobalHttpRateLimitWindow(59_999, 60);
    expect(current).toEqual({
      key: globalHttpRateLimitWindowKey(60, 0),
      index: 0,
      retryAfterSeconds: 1,
      expiresAtMs: 62_000,
      ttlSeconds: 3,
    });
    expect(resolveGlobalHttpRateLimitWindow(60_000, 60)).toMatchObject({
      key: globalHttpRateLimitWindowKey(60, 1),
      retryAfterSeconds: 60,
    });
    expect(
      globalHttpRateLimitCardinality.maximumOverlappingRedisWindowKeys,
    ).toBe(6);
  });

  it('keeps health probes in a separate fixed 60-second Redis namespace', () => {
    expect(resolveHealthHttpRateLimitWindow(59_999)).toEqual({
      key: healthHttpRateLimitWindowKey(0),
      index: 0,
      retryAfterSeconds: 1,
      expiresAtMs: 62_000,
      ttlSeconds: 3,
    });
    expect(resolveHealthHttpRateLimitWindow(60_000)).toMatchObject({
      key: healthHttpRateLimitWindowKey(1),
      retryAfterSeconds: 60,
    });
    expect(healthHttpRateLimitWindowKey(0)).not.toBe(
      globalHttpRateLimitWindowKey(60, 0),
    );
  });

  it('enforces the lower health budget independently from normal API traffic', async () => {
    const limiter = new GlobalHttpRateLimiter(
      undefined,
      configuration({ requestsPerWindow: 5, healthRequestsPerWindow: 2 }),
    );

    await expect(limiter.consumeHealth('203.0.113.20')).resolves.toEqual({
      allowed: true,
    });
    await expect(limiter.consumeHealth('203.0.113.20')).resolves.toEqual({
      allowed: true,
    });
    await expect(limiter.consumeHealth('203.0.113.20')).resolves.toMatchObject({
      allowed: false,
      retryAfterSeconds: expect.any(Number),
    });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(limiter.consume('203.0.113.20')).resolves.toEqual({
        allowed: true,
      });
    }
    await expect(limiter.consume('203.0.113.20')).resolves.toMatchObject({
      allowed: false,
    });
  });

  it('uses the health-specific Redis cardinality cap and saturates after its own limit', async () => {
    const fake = createFakeRedis();
    const limiter = new GlobalHttpRateLimiter(
      fake.redis,
      configuration({ healthRequestsPerWindow: 1 }),
    );

    await expect(limiter.consumeHealth('203.0.113.21')).resolves.toEqual({
      allowed: true,
    });
    expect(fake.eval.mock.calls).toHaveLength(1);
    expect(fake.eval.mock.calls[0]?.[2]).toContain('global-http:rate:health-ip:v1:60:');
    expect(fake.eval.mock.calls[0]?.[5]).toBe('10000');
    expect(fake.eval.mock.calls[0]?.[6]).toBe('2');
    await expect(limiter.consumeHealth('203.0.113.21')).resolves.toMatchObject({
      allowed: false,
    });
    expect(fake.eval.mock.calls[1]?.[5]).toBe('10000');
    expect(fake.eval.mock.calls[1]?.[6]).toBe('2');
  });

  it('atomically caps Redis hash fields and saturates blocked counters', async () => {
    const fake = createFakeRedis();
    const store = createRedisGlobalHttpRateLimitStore(fake.redis);
    const key = globalHttpRateLimitWindowKey(60, 5);
    const options = hitOptions({ maximumTrackedClients: 2, maximumCount: 4 });

    await expect(store.hit(key, 'hmac-client-a', options)).resolves.toEqual({
      count: 1,
      overflowed: false,
    });
    await expect(store.hit(key, 'hmac-client-b', options)).resolves.toEqual({
      count: 1,
      overflowed: false,
    });
    await expect(store.hit(key, 'hmac-client-c', options)).resolves.toEqual({
      count: 1,
      overflowed: true,
    });
    await expect(store.hit(key, 'hmac-client-d', options)).resolves.toEqual({
      count: 2,
      overflowed: true,
    });
    await expect(store.hit(key, 'hmac-client-e', options)).resolves.toEqual({
      count: 3,
      overflowed: true,
    });
    await expect(store.hit(key, 'hmac-client-f', options)).resolves.toEqual({
      count: 4,
      overflowed: true,
    });
    await expect(store.hit(key, 'hmac-client-g', options)).resolves.toEqual({
      count: 4,
      overflowed: true,
    });

    const script = String(fake.eval.mock.calls[0]?.[0]);
    expect(script).toContain("redis.call('HINCRBY'");
    expect(script).toContain("redis.call('HLEN'");
    expect(script).toContain("redis.call('HEXISTS'");
    expect(script).toContain("redis.call('EXPIRE'");
    expect(fake.eval.mock.calls[0]?.slice(1)).toEqual([
      1,
      key,
      'hmac-client-a',
      '__w116_overflow__',
      '2',
      '4',
      '62',
    ]);
    expect(fake.hashes.get(key)?.size).toBe(3); // two clients + one overflow field
  });

  it('uses a bounded process-local overflow bucket when Redis is missing', async () => {
    const limiter = new GlobalHttpRateLimiter(undefined, configuration());
    const decisions = await Promise.all(
      Array.from({ length: 5 }, () => limiter.consume('198.51.100.8')),
    );
    expect(decisions.filter((decision) => decision.allowed)).toHaveLength(3);
    expect(decisions.filter((decision) => !decision.allowed)).toHaveLength(2);
    expect(limiter.storeState()).toBe('process_local');
    expect(degradedWarning).toHaveBeenCalledWith(
      expect.stringContaining('shared_budget=false'),
    );
  });

  it('funnels new local identities into one bounded overflow counter', async () => {
    const store = createMemoryGlobalHttpRateLimitStore({
      now: () => fixedNow,
      maximumEntries: 1,
    });
    const options = hitOptions({ maximumCount: 3 });
    const key = globalHttpRateLimitWindowKey(60, 1);

    await expect(store.hit(key, 'hmac-client-a', options)).resolves.toEqual({
      count: 1,
      overflowed: false,
    });
    await expect(store.hit(key, 'hmac-client-b', options)).resolves.toEqual({
      count: 1,
      overflowed: true,
    });
    await expect(store.hit(key, 'hmac-client-c', options)).resolves.toEqual({
      count: 2,
      overflowed: true,
    });
    await expect(store.hit(key, 'hmac-client-d', options)).resolves.toEqual({
      count: 3,
      overflowed: true,
    });
    await expect(store.hit(key, 'hmac-client-e', options)).resolves.toEqual({
      count: 3,
      overflowed: true,
    });
  });

  it('reclaims expired local identities on a bounded cleanup cadence', async () => {
    let now = fixedNow;
    const store = createMemoryGlobalHttpRateLimitStore({
      now: () => now,
      maximumEntries: 1,
    });
    const key = globalHttpRateLimitWindowKey(60, 1);
    await expect(
      store.hit(key, 'hmac-client-a', hitOptions({ expiresAtMs: fixedNow + 100 })),
    ).resolves.toEqual({ count: 1, overflowed: false });
    await expect(
      store.hit(key, 'hmac-client-b', hitOptions()),
    ).resolves.toEqual({ count: 1, overflowed: true });

    now = fixedNow + 1_000;
    await expect(
      store.hit(key, 'hmac-client-b', hitOptions()),
    ).resolves.toEqual({ count: 1, overflowed: false });
  });

  it('uses process-local HMAC buckets, not Redis, without a shared key', async () => {
    const fake = createFakeRedis();
    const limiter = new GlobalHttpRateLimiter(
      fake.redis,
      configuration({ keySecret: null }),
    );
    await expect(limiter.consume('192.0.2.14')).resolves.toEqual({
      allowed: true,
    });
    expect(fake.eval).not.toHaveBeenCalled();
    expect(limiter.storeState()).toBe('process_local');
    expect(degradedWarning).toHaveBeenCalledWith(
      expect.stringContaining('reason=shared_hmac_secret_missing'),
    );
  });

  it('falls back to local enforcement on Redis outage and signals recovery', async () => {
    const fake = createFakeRedis({ fail: true });
    const recovered = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    const limiter = new GlobalHttpRateLimiter(fake.redis, configuration());
    try {
      const decisions = [];
      for (let attempt = 0; attempt < 5; attempt += 1) {
        decisions.push(await limiter.consume('198.51.100.9'));
      }
      expect(decisions.filter((decision) => decision.allowed)).toHaveLength(3);
      expect(decisions.filter((decision) => !decision.allowed)).toHaveLength(2);
      expect(fake.eval).toHaveBeenCalledTimes(1);
      expect(limiter.storeState()).toBe('process_local');
      expect(degradedWarning).toHaveBeenCalledWith(
        expect.stringContaining('global_http_rate_limit_store=degraded'),
      );
      expect(
        degradedWarning.mock.calls
          .map(([message]) => String(message))
          .join('\n'),
      ).not.toContain('198.51.100.9');

      fake.setFail(false);
      dateNow.mockReturnValue(fixedNow + 5_001);
      await expect(limiter.consume('198.51.100.9')).resolves.toEqual({
        allowed: true,
      });
      expect(limiter.storeState()).toBe('redis');
      expect(recovered).toHaveBeenCalledWith(
        'global_http_rate_limit_store=recovered backend=redis shared_budget=true scope=ip',
      );
    } finally {
      recovered.mockRestore();
    }
  });

  it('returns 503 if the bounded fallback cannot answer', async () => {
    const limiter = new GlobalHttpRateLimiter(undefined, configuration());
    const memoryStore = (
      limiter as unknown as { memoryStore: GlobalHttpRateLimitStore }
    ).memoryStore;
    jest
      .spyOn(memoryStore, 'hit')
      .mockRejectedValue(new Error('local store broken'));

    await expect(limiter.consume('192.0.2.20')).rejects.toMatchObject({
      status: 503,
      response: { code: 'GLOBAL_HTTP_RATE_LIMIT_UNAVAILABLE' },
    });
    expect(status(createGlobalHttpRateLimitUnavailableException())).toBe(503);
  });

  it('does not touch either store when the documented break-glass is enabled', async () => {
    const fake = createFakeRedis();
    const limiter = new GlobalHttpRateLimiter(
      fake.redis,
      configuration({ enabled: false }),
    );
    await expect(limiter.consume('192.0.2.21')).resolves.toEqual({ allowed: true });
    expect(fake.eval).not.toHaveBeenCalled();
    expect(limiter.storeState()).toBe('disabled');
  });

  it('resets process-local counts at the next fixed-window key', async () => {
    let now = 59_999;
    const store = createMemoryGlobalHttpRateLimitStore({ now: () => now });
    const beforeBoundary = resolveGlobalHttpRateLimitWindow(now, 60);
    expect(
      await store.hit(beforeBoundary.key, 'hmac-client-a', {
        ...hitOptions(),
        expiresAtMs: beforeBoundary.expiresAtMs,
      }),
    ).toEqual({ count: 1, overflowed: false });
    now = 60_000;
    const nextWindow = resolveGlobalHttpRateLimitWindow(now, 60);
    expect(
      await store.hit(nextWindow.key, 'hmac-client-a', {
        ...hitOptions(),
        expiresAtMs: nextWindow.expiresAtMs,
      }),
    ).toEqual({ count: 1, overflowed: false });
  });
});
