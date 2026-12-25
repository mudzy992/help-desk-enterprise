import { randomUUID } from 'node:crypto';
import { closeRedisClient } from '../../common/redis/close-redis-client';
import { createRedisClient } from '../../common/redis/create-redis-client';
import { loadRedisConfiguration } from '../../common/redis/load-redis-configuration';
import type Redis from 'ioredis';
import { SupportBundleAdmissionControl } from './support-bundle-admission-control';
import { observabilityErrorCodes } from './observability.constants';
import { supportBundleAdmissionRedisKeys, supportBundleActorWindowKey } from './support-bundle.limits';
import { SupportBundleRateLimiter } from './support-bundle-rate-limiter';

const describeIfRedis = process.env.REDIS_HOST?.trim() ? describe : describe.skip;
const sharedSecret = Buffer.alloc(32, 0x6d);
const testNow = 1_900_000_000_000;
const shortRatePolicy = {
  globalCooldownSeconds: 1,
  actorWindowSeconds: 8,
  maximumTrackedActorsPerWindow: 1,
  redisKeyExpiryGraceSeconds: 1,
};

describeIfRedis('W9.16 support-bundle cross-replica admission (real Redis)', () => {
  jest.setTimeout(20_000);
  let firstClient: Redis;
  let secondClient: Redis;
  let actorWindowKey: string;
  const rateConfiguration = {
    enabled: true,
    windowSeconds: 60,
    requestsPerWindow: 3_000,
    healthRequestsPerWindow: 300,
    keySecret: sharedSecret,
  };
  beforeAll(() => {
    const baseConfiguration = loadRedisConfiguration();
    const redisConfiguration = {
      ...baseConfiguration,
      keyPrefix: `${baseConfiguration.keyPrefix}w916-${randomUUID()}:`,
    };
    actorWindowKey = supportBundleActorWindowKey(
      shortRatePolicy.actorWindowSeconds,
      Math.floor(testNow / (shortRatePolicy.actorWindowSeconds * 1_000)),
    );
    firstClient = createRedisClient(redisConfiguration);
    secondClient = createRedisClient(redisConfiguration);
    firstClient.on('error', () => undefined);
    secondClient.on('error', () => undefined);
  });

  afterEach(async () => {
    await firstClient.del(
      supportBundleAdmissionRedisKeys.concurrencyLease,
      supportBundleAdmissionRedisKeys.globalRateLimit,
      actorWindowKey,
    );
  });

  afterAll(async () => {
    if (firstClient) {
      await firstClient.del(
        supportBundleAdmissionRedisKeys.concurrencyLease,
        supportBundleAdmissionRedisKeys.globalRateLimit,
        actorWindowKey,
      ).catch(() => 0);
      await closeRedisClient(firstClient);
    }
    if (secondClient) await closeRedisClient(secondClient);
  });

  it('serializes archive admission across replicas and releases only its own lease', async () => {
    const firstRateLimiter = new SupportBundleRateLimiter(
      firstClient,
      rateConfiguration,
      shortRatePolicy,
    );
    const secondRateLimiter = new SupportBundleRateLimiter(
      secondClient,
      rateConfiguration,
      shortRatePolicy,
    );
    const firstReplica = new SupportBundleAdmissionControl(
      firstClient,
      firstRateLimiter,
    );
    const secondReplica = new SupportBundleAdmissionControl(
      secondClient,
      secondRateLimiter,
    );

    const competingAdmissions = await Promise.allSettled([
      firstReplica.acquire(),
      secondReplica.acquire(),
    ]);
    const admitted = competingAdmissions.filter(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof firstReplica.acquire>>> =>
        result.status === 'fulfilled',
    );
    const rejected = competingAdmissions.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    expect(admitted).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({
      code: observabilityErrorCodes.busy,
    });
    expect(await secondClient.get(supportBundleAdmissionRedisKeys.concurrencyLease)).toBeTruthy();

    await admitted[0]!.value.release();
    expect(await secondClient.get(supportBundleAdmissionRedisKeys.concurrencyLease)).toBeNull();
  });

  it('shares deployment cooldown, per-actor windows, and the actor-cardinality overflow bucket', async () => {
    const firstReplica = new SupportBundleRateLimiter(
      firstClient,
      rateConfiguration,
      shortRatePolicy,
    );
    const secondReplica = new SupportBundleRateLimiter(
      secondClient,
      rateConfiguration,
      shortRatePolicy,
    );

    await expect(firstReplica.consume('super-admin-one', testNow)).resolves.toEqual({
      allowed: true,
    });
    await expect(secondReplica.consume('super-admin-two', testNow)).resolves.toMatchObject({
      allowed: false,
    });

    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await expect(secondReplica.consume('super-admin-two', testNow)).resolves.toEqual({
      allowed: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const overflowAttempts = await Promise.all(
      Array.from({ length: 100 }, (_, index) =>
        firstReplica.consume(`overflow-actor-${index}`, testNow),
      ),
    );
    expect(overflowAttempts.every((result) => !result.allowed)).toBe(true);
    await expect(firstReplica.consume('super-admin-one', testNow)).resolves.toMatchObject({
      allowed: false,
    });

    // One tracked actor plus the shared overflow field; denied parallel traffic
    // neither creates actor fields nor grows the Redis window.
    expect(await firstClient.hlen(actorWindowKey)).toBe(2);
  });
});
