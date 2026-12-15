import { bullMqTraceTelemetry } from '../observability/bullmq-trace-telemetry';
import { bullMqRedisPolicyOptions } from './redis-client-contract';
import type {
  BullMqRootConfiguration,
  RedisConfiguration,
} from './redis.types';

export function createBullMqRootConfiguration(
  configuration: RedisConfiguration,
): BullMqRootConfiguration {
  return {
    connection: {
      host: configuration.host,
      port: configuration.port,
      username: configuration.username,
      password: configuration.password,
      tls: configuration.tls,
      /*
        W1.11 (`BA-xcut-15`): BullMQ keeps the opposite policy on purpose — a worker
        mid-job must wait for Redis rather than drop the job — but the reconnect
        schedule is now stated instead of inherited from ioredis defaults.
      */
      ...bullMqRedisPolicyOptions(),
      lazyConnect: true,
    },
    prefix: configuration.queuePrefix,
    telemetry: bullMqTraceTelemetry,
  };
}
