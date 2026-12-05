import type Redis from 'ioredis';
import { ConfigurationInvalidationDispatcher } from './configuration-invalidation.dispatcher';
import {
  configurationInvalidationChannel,
  configurationInvalidationInstanceId,
  readConfigurationInvalidationMetrics,
  resetConfigurationInvalidationMetricsForTests,
} from './configuration-invalidation.bridge';

/*
 * W3.69 (`BA-config-versioning-17`).
 *
 * The dispatcher is modelled on the group-membership one (`W2.43`), with one difference
 * that these tests pin: the revision it announces is read from the database **at
 * delivery time**, not taken from the row. A row retried after a later activation must
 * not tell the other instances to converge on a generation that is already stale - the
 * number in the log line and the number in the cache-drop have to be the revision the
 * database holds now.
 */

const invalidateCaches = jest.fn();
jest.mock('../settings/invalidate-configuration-caches', () => ({
  invalidateConfigurationCaches: () => invalidateCaches(),
}));

function createDispatcherDouble(
  options: {
    readonly revision?: bigint | null;
    readonly publishError?: Error;
    readonly redisReady?: boolean;
  } = {},
) {
  const publish = jest.fn(async () => {
    if (options.publishError !== undefined) throw options.publishError;
    return 1;
  });
  const redis =
    options.redisReady === false
      ? undefined
      : ({
          status: 'ready',
          publish,
          duplicate: () => ({
            status: 'ready',
            on: () => undefined,
            connect: async () => undefined,
            subscribe: async () => undefined,
            quit: async () => 'OK',
            disconnect: () => undefined,
          }),
        } as unknown as Redis);
  const prisma = {
    configRevision: {
      findUnique: jest.fn(async () => ({
        revision: options.revision === undefined ? 42n : options.revision,
      })),
    },
  };
  const invalidate = jest.fn(async () => undefined);
  const dispatchOne = jest.fn(
    async (
      _namespace: string,
      handler: (event: { id: string; key: string; revision: number }) => Promise<void>,
    ) => {
      // `CacheInvalidationService` converts a handler rejection into `retry` (then into
      // `dead-letter` once the budget is gone); the double mirrors that, because the
      // dispatcher's contract is "what the outbox should do next", not an exception.
      try {
        await handler({ id: 'delivery-1', key: 'applied', revision: 7 });
        return 'succeeded' as const;
      } catch {
        return 'retry' as const;
      }
    },
  );
  const cacheInvalidation = {
    dispatchOne,
    schedule: jest.fn(),
    readThrough: jest.fn(),
    subscribe: jest.fn(),
    invalidate,
  };
  return {
    redis,
    publish,
    prisma,
    dispatchOne,
    dispatcher: new ConfigurationInvalidationDispatcher(
      cacheInvalidation as never,
      prisma as never,
      redis,
    ),
  };
}

describe('ConfigurationInvalidationDispatcher (W3.69)', () => {
  beforeEach(() => {
    resetConfigurationInvalidationMetricsForTests();
    invalidateCaches.mockClear();
  });

  it('delivers on the configuration namespace only', async () => {
    const double = createDispatcherDouble();

    await expect(double.dispatcher.dispatchOne()).resolves.toBe('succeeded');

    expect(double.dispatchOne).toHaveBeenCalledTimes(1);
    expect(double.dispatchOne.mock.calls[0]?.[0]).toBe('configuration.apply');
  });

  it('announces the revision the database holds now, not the one in the row', async () => {
    const double = createDispatcherDouble({ revision: 43n });

    await double.dispatcher.dispatchOne();

    expect(double.publish).toHaveBeenCalledWith(
      configurationInvalidationChannel,
      JSON.stringify({
        version: 1,
        originId: configurationInvalidationInstanceId,
        revision: 43,
      }),
    );
  });

  it('drops its own caches before it announces, so it never serves the old listing', async () => {
    const order: string[] = [];
    const double = createDispatcherDouble();
    invalidateCaches.mockImplementation(() => order.push('invalidate'));
    double.publish.mockImplementation(async () => {
      order.push('publish');
      return 1;
    });

    await double.dispatcher.dispatchOne();

    expect(order).toEqual(['invalidate', 'publish']);
  });

  it('fails the delivery when the broker is down, so the outbox retries it', async () => {
    // The row means "the others must be told". A publish that never happened is an
    // outstanding debt; swallowing it would let the outbox mark it delivered and the
    // other instances would only converge when their TTL expires. The dispatcher's
    // handler therefore throws, and the service hands the row back as `retry`.
    const double = createDispatcherDouble({
      publishError: new Error('BROKER_DOWN'),
    });

    await expect(double.dispatcher.dispatchOne()).resolves.toBe('retry');
    expect(double.publish).toHaveBeenCalledTimes(1);
    // The local cache drop still happened: this instance must not keep serving the old
    // listing just because the broker is unreachable.
    expect(invalidateCaches).toHaveBeenCalledTimes(1);
  });

  it('delivers locally without announcing when the installation has no broker', async () => {
    const double = createDispatcherDouble({ redisReady: false });

    await expect(double.dispatcher.dispatchOne()).resolves.toBe('succeeded');

    expect(invalidateCaches).toHaveBeenCalledTimes(1);
    expect(readConfigurationInvalidationMetrics().publishSkipped).toBe(0);
  });

  it('does nothing when the outbox is empty', async () => {
    const double = createDispatcherDouble();
    (double.dispatchOne as jest.Mock).mockResolvedValueOnce('idle');

    await expect(double.dispatcher.dispatchOne()).resolves.toBe('idle');
    expect(invalidateCaches).not.toHaveBeenCalled();
  });

  it('does not run two drains at once', async () => {
    // The interval fires every three seconds; a slow broker must not stack ticks and
    // deliver the same row twice.
    const double = createDispatcherDouble();
    let active = 0;
    let maxActive = 0;
    let release: (() => void) | undefined;
    (double.dispatchOne as jest.Mock).mockImplementation(
      async (
        _namespace: string,
        handler: (event: { id: string; key: string; revision: number }) => Promise<void>,
      ) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (maxActive === 1) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        await handler({ id: 'd1', key: 'applied', revision: 1 });
        active -= 1;
        return 'idle';
      },
    );

    const first = double.dispatcher.drain();
    const second = double.dispatcher.drain();
    release?.();
    await Promise.all([first, second]);

    expect(maxActive).toBe(1);
  });
});
