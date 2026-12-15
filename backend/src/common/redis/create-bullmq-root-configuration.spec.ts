import { bullMqTraceTelemetry } from '../observability/bullmq-trace-telemetry';
import { createBullMqRootConfiguration } from './create-bullmq-root-configuration';
import { redisReconnectInitialDelayMs, redisReconnectMaxDelayMs } from './redis-client-contract';
import type { RedisConfiguration } from './redis.types';

describe('createBullMqRootConfiguration', () => {
  const configuration: RedisConfiguration = {
    host: 'redis-core',
    port: 6379,
    username: 'servicedesk',
    password: 'change-me',
    keyPrefix: 'servicedesk:',
    queuePrefix: 'bull:servicedesk',
  };

  it('builds BullMQ connection options without sharing the app key prefix', () => {
    expect(createBullMqRootConfiguration(configuration)).toEqual({
      connection: {
        host: 'redis-core',
        port: 6379,
        username: 'servicedesk',
        password: 'change-me',
        tls: undefined,
        /*
          W1.11 (`BA-xcut-15`): the reconnect schedule is now an explicit part of the
          contract instead of an ioredis default. `maxRetriesPerRequest: null` stays —
          a worker mid-job must wait for Redis, not drop the job — while the delay is
          the shared capped one (`redisReconnectDelayMs`).
        */
        maxRetriesPerRequest: null,
        lazyConnect: true,
        retryStrategy: expect.any(Function),
      },
      prefix: 'bull:servicedesk',
      telemetry: bullMqTraceTelemetry,
    });
  });

  it('retry strategija je ugovorena, a ne ioredis default', () => {
    const connection = createBullMqRootConfiguration(configuration).connection;
    expect(connection.retryStrategy(1)).toBe(redisReconnectInitialDelayMs);
    expect(connection.retryStrategy(50)).toBe(redisReconnectMaxDelayMs);
  });
});
