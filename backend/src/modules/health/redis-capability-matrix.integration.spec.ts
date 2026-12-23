import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import type Redis from 'ioredis';
import { closeRedisClient } from '../../common/redis/close-redis-client';
import { createBullMqRootConfiguration } from '../../common/redis/create-bullmq-root-configuration';
import { createRedisClient } from '../../common/redis/create-redis-client';
import { loadRedisConfiguration } from '../../common/redis/load-redis-configuration';
import type { RedisConfiguration } from '../../common/redis/redis.types';
import { edgeEventRedisChannel } from '../integration-queue/integration-queue.constants';
import {
  checkRealtimeAdapterSubscriptions,
  createWebsocketRedisAdapter,
} from '../websocket/ws-redis-adapter';

const describeIfRedis = process.env.REDIS_HOST?.trim() ? describe : describe.skip;
const logger = { warn: () => undefined, log: () => undefined };

function waitForRedisMessage(
  client: Redis,
  expectedChannel: string,
  expectedMessage: string,
  timeoutMs = 5_000,
): { readonly promise: Promise<string | undefined>; readonly cancel: () => void } {
  let resolveMessage: (message: string | undefined) => void = () => undefined;
  let settled = false;
  const promise = new Promise<string | undefined>((resolve) => {
    resolveMessage = resolve;
  });
  const finish = (message: string | undefined): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    client.removeListener('message', onMessage);
    resolveMessage(message);
  };
  const onMessage = (channel: string, message: string): void => {
    if (channel === expectedChannel && message === expectedMessage) finish(message);
  };
  client.on('message', onMessage);
  const timer = setTimeout(() => finish(undefined), timeoutMs);
  return { promise, cancel: () => finish(undefined) };
}

describeIfRedis('Redis capability matrix (real Redis, W9.7 / BA-health-07)', () => {
  jest.setTimeout(30_000);

  let configuration: RedisConfiguration;
  let keyValueClient: Redis;
  let isolatedObserver: Redis;
  const keysToClean = new Set<string>();

  beforeAll(() => {
    // Exercise the same key and queue namespace shape used by production/staging,
    // while keeping every actual key under this suite's UUID-scoped suffixes.
    const deploymentEnvironment =
      process.env.REDIS_CAPABILITY_DEPLOYMENT_ENV?.trim() ||
      process.env.DEPLOYMENT_ENV?.trim() ||
      'production';
    const configured = loadRedisConfiguration({
      ...process.env,
      DEPLOYMENT_ENV: deploymentEnvironment,
    });
    const capabilityUsername = process.env.REDIS_CAPABILITY_USERNAME?.trim();
    const capabilityPassword = process.env.REDIS_CAPABILITY_PASSWORD;
    if ((capabilityUsername === undefined) !== (capabilityPassword === undefined)) {
      throw new Error('REDIS_CAPABILITY_USERNAME and REDIS_CAPABILITY_PASSWORD must be set together');
    }
    configuration = {
      ...configured,
      ...(capabilityUsername === undefined ? {} : { username: capabilityUsername }),
      ...(capabilityPassword === undefined ? {} : { password: capabilityPassword }),
    };
    const namespace = randomUUID();
    // Keep the deployment namespace intact, then isolate every key this suite writes
    // beneath a per-run UUID. The observer has a disjoint prefix.
    keyValueClient = createRedisClient({
      ...configuration,
      keyPrefix: `${configuration.keyPrefix}health-capability:${namespace}:`,
    });
    isolatedObserver = createRedisClient({
      ...configuration,
      keyPrefix: `${configuration.keyPrefix}health-capability-observer:${namespace}:`,
    });
    keyValueClient.on('error', () => undefined);
    isolatedObserver.on('error', () => undefined);
  });

  afterEach(async () => {
    if (keysToClean.size === 0) return;
    const keys = [...keysToClean];
    keysToClean.clear();
    await keyValueClient.del(...keys);
  });

  afterAll(async () => {
    if (keyValueClient) await closeRedisClient(keyValueClient);
    if (isolatedObserver) await closeRedisClient(isolatedObserver);
  });

  it('SET/EX, TTL, GET, expiry and DEL stay inside the unique application key prefix', async () => {
    const nonce = randomUUID();
    const expiringKey = `matrix:expiry:${nonce}`;
    const deletedKey = `matrix:delete:${nonce}`;
    keysToClean.add(expiringKey);
    keysToClean.add(deletedKey);

    const expirySeconds = 3;
    await expect(
      keyValueClient.set(expiringKey, `value-${nonce}`, 'EX', expirySeconds),
    ).resolves.toBe('OK');
    await expect(isolatedObserver.get(expiringKey)).resolves.toBeNull();
    await expect(keyValueClient.get(expiringKey)).resolves.toBe(`value-${nonce}`);

    const ttl = await keyValueClient.ttl(expiringKey);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(expirySeconds);
    await new Promise((resolve) => setTimeout(resolve, expirySeconds * 1_000 + 250));
    await expect(keyValueClient.get(expiringKey)).resolves.toBeNull();
    await expect(keyValueClient.ttl(expiringKey)).resolves.toBe(-2);

    await expect(
      keyValueClient.set(deletedKey, `delete-${nonce}`, 'EX', 60),
    ).resolves.toBe('OK');
    await expect(isolatedObserver.get(deletedKey)).resolves.toBeNull();
    await expect(keyValueClient.del(deletedKey)).resolves.toBe(1);
    await expect(keyValueClient.get(deletedKey)).resolves.toBeNull();
  });

  it('BullMQ can add, read back and remove a job under an isolated queue prefix', async () => {
    const root = createBullMqRootConfiguration(configuration);
    const namespace = randomUUID();
    const queueName = `health-capability-${namespace}`;
    const queuePrefix = `${root.prefix}:health-capability:${namespace}`;
    const jobId = `health-capability-${namespace}`;
    const queue = new Queue(queueName, { ...root, prefix: queuePrefix });
    const isolatedObserver = new Queue(queueName, {
      ...root,
      prefix: `${root.prefix}:health-capability-observer:${namespace}`,
    });
    queue.on('error', () => undefined);
    isolatedObserver.on('error', () => undefined);

    try {
      await Promise.all([queue.waitUntilReady(), isolatedObserver.waitUntilReady()]);
      const job = await queue.add(
        '__health_capability_probe__',
        { capabilityProbe: true, nonce: namespace },
        {
          jobId,
          attempts: 1,
          delay: 0,
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
      expect(job.id).toBe(jobId);
      await expect(queue.getJob(jobId)).resolves.toMatchObject({
        id: jobId,
        data: { capabilityProbe: true, nonce: namespace },
      });
      await expect(isolatedObserver.getJob(jobId)).resolves.toBeUndefined();

      await expect(queue.remove(jobId)).resolves.toBe(1);
      await expect(queue.getJob(jobId)).resolves.toBeUndefined();
    } finally {
      // Both prefixes are UUID-scoped; cleanup cannot reach another queue's keys.
      try {
        await Promise.all([
          queue.obliterate({ force: true }),
          isolatedObserver.obliterate({ force: true }),
        ]);
      } finally {
        await Promise.all([queue.close(), isolatedObserver.close()]);
      }
    }
  });

  it('application SUBSCRIBE/PUBLISH works on the integration-event channel', async () => {
    const publisher = createRedisClient(configuration, { forRealtimeAdapter: true });
    const subscriber = createRedisClient(configuration, { forRealtimeAdapter: true });
    publisher.on('error', () => undefined);
    subscriber.on('error', () => undefined);

    const nonce = randomUUID();
    // Valid, unique edge-event data means any independently running consumer can only
    // emit to a synthetic user id; this probe does not mutate application state.
    const payload = JSON.stringify({
      userId: `health-capability-${nonce}`,
      eventName: '__redis_capability_probe__',
      data: { nonce },
    });
    const received = waitForRedisMessage(subscriber, edgeEventRedisChannel, payload);

    try {
      await subscriber.subscribe(edgeEventRedisChannel);
      const subscriberCount = await publisher.publish(edgeEventRedisChannel, payload);
      expect(subscriberCount).toBeGreaterThan(0);
      await expect(received.promise).resolves.toBe(payload);
    } finally {
      received.cancel();
      await subscriber.unsubscribe(edgeEventRedisChannel).catch(() => 0);
      await Promise.all([
        closeRedisClient(publisher),
        closeRedisClient(subscriber),
      ]);
    }
  });

  it('Socket.IO ACL subscriptions and the real room-channel Pub/Sub echo are allowed', async () => {
    await expect(
      checkRealtimeAdapterSubscriptions(configuration, logger, { timeoutMs: 2_000 }),
    ).resolves.toBe('allowed');

    const handle = createWebsocketRedisAdapter(configuration, logger);
    if (handle === null) throw new Error('Redis adapter handle was not created');
    let stopHealthMonitor: (() => void) | undefined;

    try {
      const healthy = new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error('Redis adapter capability probe did not become healthy')),
          5_000,
        );
        stopHealthMonitor = handle.startHealthMonitor(
          (state, reason) => {
            clearTimeout(timeout);
            if (state === 'healthy') resolve(reason);
            else reject(new Error(`Redis adapter capability probe degraded: ${reason}`));
          },
          { intervalMs: 60_000, timeoutMs: 2_000 },
        );
      });

      await expect(healthy).resolves.toBe('probe_ok');
    } finally {
      stopHealthMonitor?.();
      await handle.close();
    }
  });
});
