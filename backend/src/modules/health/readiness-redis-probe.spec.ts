import type Redis from 'ioredis';
import { withTimeout } from './health-probes';
import { withReadinessRedisProbe } from './readiness-redis-probe';

describe('isolated readiness Redis probe', () => {
  it('disconnects its owned client and settles pending work when the outer deadline aborts', async () => {
    jest.useFakeTimers();
    let activeCommands = 0;
    let rejectPing: ((error: Error) => void) | undefined;
    const probeClient = {
      on: jest.fn(),
      connect: jest.fn().mockResolvedValue(undefined),
      ping: jest.fn(() => {
        activeCommands += 1;
        return new Promise<string>((_resolve, reject) => {
          rejectPing = reject;
        });
      }),
      disconnect: jest.fn(() => {
        if (activeCommands > 0) {
          activeCommands -= 1;
          rejectPing?.(new Error('Redis connection closed'));
        }
      }),
    };
    const source = {
      options: { keyPrefix: 'servicedesk:' },
      duplicate: jest.fn(() => probeClient),
    } as unknown as Redis;
    let operation: Promise<unknown> | undefined;

    try {
      const pending = withTimeout((signal) => {
        operation = withReadinessRedisProbe(
          source,
          signal,
          25,
          (client) => client.ping(),
        );
        return operation;
      }, 25);
      const timeout = expect(pending).rejects.toThrow('timeout after 25 ms');
      await jest.advanceTimersByTimeAsync(0);
      expect(operation).toBeDefined();
      const operationFailure = expect(operation).rejects.toThrow('Redis connection closed');

      await jest.advanceTimersByTimeAsync(25);
      await Promise.all([timeout, operationFailure]);

      expect(source.duplicate).toHaveBeenCalledWith({
        keyPrefix: 'servicedesk:',
        connectTimeout: 25,
        commandTimeout: 275,
        maxRetriesPerRequest: 0,
      });
      expect(probeClient.ping).toHaveBeenCalledTimes(1);
      expect(probeClient.disconnect).toHaveBeenCalledTimes(2);
      expect(activeCommands).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('can omit ioredis keyPrefix when handing the client to BullMQ', async () => {
    const probeClient = {
      on: jest.fn(),
      connect: jest.fn().mockResolvedValue(undefined),
      disconnect: jest.fn(),
    };
    const source = {
      options: { keyPrefix: 'servicedesk:' },
      duplicate: jest.fn(() => probeClient),
    } as unknown as Redis;
    const controller = new AbortController();

    await expect(
      withReadinessRedisProbe(source, controller.signal, 100, async () => 'ready', {
        keyPrefix: 'none',
      }),
    ).resolves.toBe('ready');
    expect(source.duplicate).toHaveBeenCalledWith({
      keyPrefix: undefined,
      connectTimeout: 100,
      commandTimeout: 350,
      maxRetriesPerRequest: 0,
    });
    expect(probeClient.disconnect).toHaveBeenCalledTimes(1);
  });
});
