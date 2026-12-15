import type Redis from 'ioredis';
import { closeRedisClient } from '../redis/close-redis-client';
import { createRedisClient } from '../redis/create-redis-client';
import { loadRedisConfiguration } from '../redis/load-redis-configuration';
import {
  globalHttpRateLimitClientFingerprint,
  globalHttpRateLimitWindowKey,
  GlobalHttpRateLimiter,
  resolveGlobalHttpRateLimitWindow,
} from './global-http-rate-limit';
import {
  globalHttpRateLimitCardinality,
  type GlobalHttpRateLimitConfiguration,
} from './global-http-rate-limit.configuration';

const describeIfRedis = process.env.REDIS_HOST?.trim()
  ? describe
  : describe.skip;

const integrationSecret = Buffer.from('w116-real-redis-integration-secret');
const integrationConfiguration: GlobalHttpRateLimitConfiguration = {
  enabled: true,
  windowSeconds: 2,
  requestsPerWindow: 3,
  keySecret: integrationSecret,
};
const baseNow = 2_000_000;
const firstWindow = resolveGlobalHttpRateLimitWindow(baseNow, 2);
const secondWindowKey = globalHttpRateLimitWindowKey(2, firstWindow.index + 1);

describeIfRedis(
  'W1.16 distributed inbound HTTP rate limit (real Redis)',
  () => {
    jest.setTimeout(20_000);
    let firstClient: Redis;
    let secondClient: Redis;
    let dateNow: jest.SpyInstance<number, []>;
    const ip = '198.51.100.210';
    const fingerprint = globalHttpRateLimitClientFingerprint(
      ip,
      integrationSecret,
    );

    beforeAll(() => {
      const configuration = loadRedisConfiguration();
      firstClient = createRedisClient(configuration);
      secondClient = createRedisClient(configuration);
      firstClient.on('error', () => undefined);
      secondClient.on('error', () => undefined);
    });

    beforeEach(async () => {
      dateNow = jest.spyOn(Date, 'now').mockReturnValue(baseNow);
      await firstClient.del(firstWindow.key, secondWindowKey);
    });

    afterEach(() => {
      dateNow.mockRestore();
    });

    afterAll(async () => {
      if (firstClient) {
        await firstClient.del(firstWindow.key, secondWindowKey).catch(() => 0);
        await closeRedisClient(firstClient);
      }
      if (secondClient) await closeRedisClient(secondClient);
    });

    it('shares one bounded atomic IP budget across replicas and expires its hash window', async () => {
      const firstReplica = new GlobalHttpRateLimiter(
        firstClient,
        integrationConfiguration,
      );
      const secondReplica = new GlobalHttpRateLimiter(
        secondClient,
        integrationConfiguration,
      );
      const results = await Promise.all(
        Array.from({ length: 7 }, (_, index) =>
          (index % 2 === 0 ? firstReplica : secondReplica).consume(ip),
        ),
      );

      expect(results.filter((result) => result.allowed)).toHaveLength(3);
      expect(results.filter((result) => !result.allowed)).toHaveLength(4);
      expect(JSON.stringify(results)).not.toContain(ip);
      expect(await firstClient.type(firstWindow.key)).toBe('hash');
      expect(await firstClient.hlen(firstWindow.key)).toBe(1);
      expect(await firstClient.hget(firstWindow.key, fingerprint)).toBe('4');
      const ttl = await firstClient.pttl(firstWindow.key);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(
        (integrationConfiguration.windowSeconds +
          globalHttpRateLimitCardinality.redisKeyExpiryGraceSeconds) *
          1_000,
      );

      // The hash TTL is at most one fixed window plus grace. Advance the clock
      // only after it has expired, then prove the next fixed-window key starts at 1.
      await new Promise((resolve) => setTimeout(resolve, 4_100));
      expect(await firstClient.type(firstWindow.key)).toBe('none');
      dateNow.mockReturnValue(baseNow + 2_000);
      await expect(firstReplica.consume(ip)).resolves.toEqual({ allowed: true });
      expect(await secondClient.hget(secondWindowKey, fingerprint)).toBe('1');
      const nextTtl = await secondClient.pttl(secondWindowKey);
      expect(nextTtl).toBeGreaterThan(0);
      expect(nextTtl).toBeLessThanOrEqual(4_000);
      expect(globalHttpRateLimitCardinality.maximumOverlappingRedisWindowKeys).toBe(3);
    });
  },
);
