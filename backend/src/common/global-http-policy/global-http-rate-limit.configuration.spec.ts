import {
  defaultGlobalHttpRateLimitConfiguration,
  globalHttpRateLimitBounds,
  globalHttpRateLimitCardinality,
  loadGlobalHttpRateLimitConfiguration,
} from './global-http-rate-limit.configuration';

describe('loadGlobalHttpRateLimitConfiguration (W1.16, BA-xcut-22)', () => {
  it('defaults to an enabled, bounded 3000-per-minute global budget', () => {
    expect(loadGlobalHttpRateLimitConfiguration({})).toEqual(
      defaultGlobalHttpRateLimitConfiguration,
    );
  });

  it.each(['false', '0', 'off', 'no'])(
    'supports explicit break-glass disable value %s',
    (enabled) => {
      expect(
        loadGlobalHttpRateLimitConfiguration({
          GLOBAL_HTTP_RATE_LIMIT_ENABLED: enabled,
        }).enabled,
      ).toBe(false);
    },
  );

  it('keeps the default on for unknown enabled values and malformed bounds', () => {
    const loaded = loadGlobalHttpRateLimitConfiguration({
      GLOBAL_HTTP_RATE_LIMIT_ENABLED: 'maybe',
      GLOBAL_HTTP_RATE_LIMIT_WINDOW_SECONDS: '1',
      GLOBAL_HTTP_RATE_LIMIT_REQUESTS_PER_WINDOW: 'Infinity',
    });
    expect(loaded.enabled).toBe(true);
    expect(loaded.windowSeconds).toBe(
      defaultGlobalHttpRateLimitConfiguration.windowSeconds,
    );
    expect(loaded.requestsPerWindow).toBe(
      defaultGlobalHttpRateLimitConfiguration.requestsPerWindow,
    );
    expect(globalHttpRateLimitBounds.windowSeconds).toEqual({ min: 10, max: 3_600 });
    expect(globalHttpRateLimitBounds.requestsPerWindow).toEqual({
      min: 10,
      max: 100_000,
    });
  });

  it('accepts in-bound deployment values and a dedicated base64 HMAC key', () => {
    const key = Buffer.alloc(32, 23);
    const loaded = loadGlobalHttpRateLimitConfiguration({
      GLOBAL_HTTP_RATE_LIMIT_ENABLED: 'true',
      GLOBAL_HTTP_RATE_LIMIT_WINDOW_SECONDS: '120',
      GLOBAL_HTTP_RATE_LIMIT_REQUESTS_PER_WINDOW: '6000',
      GLOBAL_HTTP_RATE_LIMIT_KEY_SECRET: `base64:${key.toString('base64')}`,
    });
    expect(loaded).toEqual({
      enabled: true,
      windowSeconds: 120,
      requestsPerWindow: 6_000,
      keySecret: key,
    });
  });

  it('does not accept a short key as the shared HMAC secret', () => {
    expect(
      loadGlobalHttpRateLimitConfiguration({
        GLOBAL_HTTP_RATE_LIMIT_KEY_SECRET: 'too-short',
      }).keySecret,
    ).toBeNull();
  });

  it('pins the Redis hash-field, local-map and active-key budgets', () => {
    expect(globalHttpRateLimitCardinality).toEqual({
      maximumTrackedClientsPerRedisWindow: 25_000,
      maximumProcessLocalEntries: 10_000,
      redisKeyExpiryGraceSeconds: 2,
      maximumOverlappingRedisWindowKeys: 3,
    });
  });
});
