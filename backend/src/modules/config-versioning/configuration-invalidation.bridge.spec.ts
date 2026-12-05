import type Redis from 'ioredis';
import {
  configurationInvalidationChannel,
  configurationInvalidationInstanceId,
  parseConfigurationInvalidationMessage,
  publishConfigurationInvalidation,
  readConfigurationInvalidationMetrics,
  resetConfigurationInvalidationMetricsForTests,
  startConfigurationInvalidationSubscriber,
} from './configuration-invalidation.bridge';

/*
 * W3.69 (`BA-config-versioning-17`).
 *
 * The channel is the fast path; the outbox row is the truth. These tests pin the parts
 * that make the fast path safe to lose and unsafe to trust:
 *
 * - a message this build does not understand is dropped, never half-applied;
 * - a publisher that is not `ready` swallows the message quietly (it is retried from the
 *   outbox, not from here);
 * - an instance ignores its own message, so it does not clear caches twice for one apply;
 * - a message from another instance clears this instance's caches before anything reads
 *   them again.
 */

type MessageHandler = (channel: string, message: string) => void;

function createRedisDouble(options: { readonly failDuplicate?: boolean } = {}): {
  source: Redis;
  deliver: (message: string) => void;
  subscribeCalls: string[];
} {
  const handlers: MessageHandler[] = [];
  const subscribeCalls: string[] = [];
  const subscriber: Record<string, unknown> = {
    status: 'ready',
    on: (event: string, handler: MessageHandler) => {
      if (event === 'message') handlers.push(handler);
      return subscriber;
    },
    connect: async () => undefined,
    subscribe: async (channel: string) => {
      subscribeCalls.push(channel);
      return 1;
    },
    quit: async () => 'OK',
    disconnect: () => undefined,
  };
  const source = {
    duplicate: () => {
      if (options.failDuplicate === true) throw new Error('redis unavailable');
      return subscriber;
    },
  };
  return {
    source: source as unknown as Redis,
    subscribeCalls,
    deliver: (message: string) =>
      handlers.forEach((handler) => handler(configurationInvalidationChannel, message)),
  };
}

const invalidateCaches = jest.fn();
jest.mock('../settings/invalidate-configuration-caches', () => ({
  invalidateConfigurationCaches: () => invalidateCaches(),
}));

function logger() {
  return { warn: jest.fn(), log: jest.fn() };
}

describe('configuration invalidation bridge (W3.69)', () => {
  beforeEach(() => {
    resetConfigurationInvalidationMetricsForTests();
    invalidateCaches.mockClear();
  });

  describe('parse', () => {
    it('accepts exactly the message this build writes', () => {
      expect(
        parseConfigurationInvalidationMessage(
          JSON.stringify({ version: 1, originId: 'instance-b', revision: 12 }),
        ),
      ).toEqual({ version: 1, originId: 'instance-b', revision: 12 });
    });

    it.each([
      ['not json', 'configuration.apply:1'],
      ['wrong version', JSON.stringify({ version: 2, originId: 'b', revision: 1 })],
      ['no origin', JSON.stringify({ version: 1, revision: 1 })],
      ['fractional revision', JSON.stringify({ version: 1, originId: 'b', revision: 1.5 })],
      ['zero revision', JSON.stringify({ version: 1, originId: 'b', revision: 0 })],
      ['string revision', JSON.stringify({ version: 1, originId: 'b', revision: '3' })],
      ['null', 'null'],
    ])('rejects a %s message', (_label, raw) => {
      expect(parseConfigurationInvalidationMessage(raw)).toBeNull();
    });
  });

  describe('publish', () => {
    it('publishes on the configuration channel and counts the attempt', async () => {
      const publish = jest.fn(async () => 1);

      await expect(
        publishConfigurationInvalidation(
          { status: 'ready', publish },
          { version: 1, originId: 'instance-a', revision: 4 },
        ),
      ).resolves.toBe(true);

      expect(publish).toHaveBeenCalledWith(
        'servicedesk:configuration:invalidated',
        JSON.stringify({ version: 1, originId: 'instance-a', revision: 4 }),
      );
      expect(readConfigurationInvalidationMetrics()).toMatchObject({
        publishAttempts: 1,
        publishSkipped: 0,
      });
    });

    it('skips without an error when there is no broker', async () => {
      // Single-process installations have no Redis. Their caches still expire; the
      // dispatcher must not treat this as a failed delivery.
      await expect(
        publishConfigurationInvalidation(null, {
          version: 1,
          originId: 'instance-a',
          revision: 4,
        }),
      ).resolves.toBe(false);
      expect(readConfigurationInvalidationMetrics().publishSkipped).toBe(1);
    });

    it('skips a publisher that is reconnecting', async () => {
      const publish = jest.fn(async () => 1);

      await expect(
        publishConfigurationInvalidation(
          { status: 'reconnecting', publish },
          { version: 1, originId: 'instance-a', revision: 4 },
        ),
      ).resolves.toBe(false);
      expect(publish).not.toHaveBeenCalled();
    });

    it('reports a failed publish instead of throwing into the apply', async () => {
      const publish = jest.fn(async () => {
        throw new Error('BROKER_DOWN');
      });

      await expect(
        publishConfigurationInvalidation(
          { status: 'ready', publish },
          { version: 1, originId: 'instance-a', revision: 4 },
        ),
      ).resolves.toBe(false);
    });

    it('gives up on a publish that hangs instead of holding the tick open', async () => {
      const publish = jest.fn(() => new Promise(() => undefined));

      await expect(
        publishConfigurationInvalidation(
          { status: 'ready', publish },
          { version: 1, originId: 'instance-a', revision: 4 },
          5,
        ),
      ).resolves.toBe(false);
    });
  });

  describe('subscriber', () => {
    it('subscribes to the one configuration channel', async () => {
      const redis = createRedisDouble();

      const subscription = await startConfigurationInvalidationSubscriber({
        source: redis.source,
        logger: logger(),
      });

      expect(redis.subscribeCalls).toEqual(['servicedesk:configuration:invalidated']);
      await subscription.close();
    });

    it('drops this instance caches for a message from another instance', async () => {
      const redis = createRedisDouble();
      const subscription = await startConfigurationInvalidationSubscriber({
        source: redis.source,
        logger: logger(),
      });

      redis.deliver(
        JSON.stringify({ version: 1, originId: 'instance-b', revision: 31 }),
      );

      expect(invalidateCaches).toHaveBeenCalledTimes(1);
      expect(readConfigurationInvalidationMetrics().received).toBe(1);
      await subscription.close();
    });

    it('ignores its own message', async () => {
      // The publishing instance already dropped its caches at commit time; doing it
      // again on the echo would only add a second window in which a warm read repopulates.
      const redis = createRedisDouble();
      const subscription = await startConfigurationInvalidationSubscriber({
        source: redis.source,
        logger: logger(),
      });

      redis.deliver(
        JSON.stringify({
          version: 1,
          originId: configurationInvalidationInstanceId,
          revision: 31,
        }),
      );

      expect(invalidateCaches).not.toHaveBeenCalled();
      await subscription.close();
    });

    it('counts and ignores an unreadable message', async () => {
      const redis = createRedisDouble();
      const warnings = logger();
      const subscription = await startConfigurationInvalidationSubscriber({
        source: redis.source,
        logger: warnings,
      });

      redis.deliver('{"version":2}');

      expect(invalidateCaches).not.toHaveBeenCalled();
      expect(readConfigurationInvalidationMetrics().rejected).toBe(1);
      expect(warnings.warn).toHaveBeenCalledWith(
        'configuration_invalidation_message_invalid',
      );
      await subscription.close();
    });

    it('keeps listening when a cache drop throws', async () => {
      // A failed eviction must not unsubscribe the instance: the next message - or the
      // TTL - is the only other chance it has to converge.
      invalidateCaches.mockImplementationOnce(() => {
        throw new Error('CACHE_EVICTION_FAILED');
      });
      const redis = createRedisDouble();
      const warnings = logger();
      const subscription = await startConfigurationInvalidationSubscriber({
        source: redis.source,
        logger: warnings,
      });

      redis.deliver(JSON.stringify({ version: 1, originId: 'instance-b', revision: 2 }));

      expect(warnings.warn).toHaveBeenCalledWith(
        'configuration_invalidation_apply_failed type=Error',
      );
      await subscription.close();
    });
  });
});
