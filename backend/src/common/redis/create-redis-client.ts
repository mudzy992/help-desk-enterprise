import Redis from 'ioredis';
import { redisClientPolicyOptions } from './redis-client-contract';
import type { RedisConfiguration } from './redis.types';

export function createRedisClient(
  configuration: RedisConfiguration,
  options: { readonly forRealtimeAdapter?: boolean } = {},
): Redis {
  return new Redis({
    host: configuration.host,
    port: configuration.port,
    username: configuration.username,
    password: configuration.password,
    keyPrefix: configuration.keyPrefix,
    tls: configuration.tls,
    lazyConnect: true,
    /*
      W1.11 (`BA-xcut-15`): the reconnect/timeout policy lives in one place so the
      shared client, the WS adapter and the CLI clients cannot drift apart. A command
      on a broken connection is now bounded (~250 ms–1.5 s) instead of the measured
      10.5 s of ioredis defaults, so the existing fail-open branches take their
      fallback when they were written to. The realtime adapter asks for the variant
      without the per-command ceiling — a late PUBLISH is a delivered event, not a slow
      page load.
    */
    ...redisClientPolicyOptions({ forRealtimeAdapter: options.forRealtimeAdapter }),
  });
}
