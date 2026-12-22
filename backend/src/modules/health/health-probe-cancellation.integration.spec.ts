import { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { createRedisClient } from '../../common/redis/create-redis-client';
import { loadRedisConfiguration } from '../../common/redis/load-redis-configuration';
import { withTimeout } from './health-probes';
import { probeQueueWriteOnIsolatedRedis, readinessQueueProbeName } from './queue-write-probe';
import { withReadinessRedisProbe } from './readiness-redis-probe';

/*
  W9.1 (BA-health-01): use the real Redis service to hold a blocking command open,
  prove the probe-owned socket closes at its deadline, then prove the service accepts
  a fresh probe. A separate BullMQ case verifies the isolated queue connection and
  that the stable probe job ID is removed after add/read-back.
*/
const describeIfRedis = process.env.REDIS_HOST ? describe : describe.skip;

describeIfRedis('readiness probe cancellation (real Redis, W9.1)', () => {
  jest.setTimeout(30_000);
  let source: Redis;

  beforeAll(() => {
    source = createRedisClient(loadRedisConfiguration());
    source.on('error', () => undefined);
  });

  afterAll(() => {
    source.disconnect();
  });

  it('closes a socket blocked in Redis and recovers on the next probe', async () => {
    let cancelledClient: Redis | undefined;
    let operation: Promise<unknown> | undefined;
    let workSettled = false;
    let announceStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      announceStarted = resolve;
    });
    const timeoutMs = 250;
    const key = `__health_probe_blocked__:${randomUUID()}`;
    const pending = withTimeout((signal) => {
      operation = withReadinessRedisProbe(source, signal, timeoutMs, async (client) => {
        cancelledClient = client;
        try {
          const command = client.blpop(key, 0);
          announceStarted?.();
          return await command;
        } finally {
          workSettled = true;
        }
      });
      return operation;
    }, timeoutMs);
    const timeout = expect(pending).rejects.toThrow(`timeout after ${timeoutMs} ms`);

    await started;
    await timeout;
    await expect(operation).rejects.toThrow();
    expect(workSettled).toBe(true);
    expect(cancelledClient).toBeDefined();
    expect(['close', 'end']).toContain(cancelledClient?.status);

    await expect(
      withTimeout(
        (signal) => withReadinessRedisProbe(source, signal, 2_000, (client) => client.ping()),
        2_000,
      ),
    ).resolves.toBe('PONG');
  });

  it('uses an isolated BullMQ connection and leaves no probe job after read-back', async () => {
    const suffix = randomUUID();
    const queueName = `health-probe-${suffix}`;
    const queuePrefix = `health-probe-${suffix}`;
    const probeJobId = `health-readiness-${suffix}`;

    await expect(
      withTimeout(
        (signal) =>
          probeQueueWriteOnIsolatedRedis({
            source,
            signal,
            timeoutMs: 2_000,
            queuePrefix,
            queueName,
            probeJobId,
          }),
        2_000,
      ),
    ).resolves.toBeUndefined();

    const verificationClient = source.duplicate({
      keyPrefix: undefined,
      connectTimeout: 2_000,
      commandTimeout: 2_000,
      maxRetriesPerRequest: 0,
    });
    verificationClient.on('error', () => undefined);
    const queue = new Queue(queueName, {
      connection: verificationClient,
      prefix: queuePrefix,
      skipVersionCheck: true,
      skipMetasUpdate: true,
    });
    queue.on('error', () => undefined);
    try {
      await queue.waitUntilReady();
      await expect(queue.getJob(probeJobId)).resolves.toBeUndefined();
      expect(readinessQueueProbeName).toBe('__readiness_probe__');
    } finally {
      await queue.close().catch(() => undefined);
      verificationClient.disconnect();
    }
  });
});
