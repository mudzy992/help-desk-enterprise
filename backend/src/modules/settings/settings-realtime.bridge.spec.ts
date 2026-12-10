import type Redis from 'ioredis';
import {
  parseSettingsRealtimeMessage,
  publishSettingsRealtime,
  readSettingsRealtimeMetrics,
  resetSettingsRealtimeMetricsForTests,
  settingsRealtimeChannel,
  settingsRealtimeInstanceId,
  startSettingsRealtimeSubscriber,
  type SettingsRealtimeMessage,
} from './settings-realtime.bridge';
import { setSharedSettingsSnapshotTtlMs } from './settings-snapshot';

type MessageHandler = (channel: string, message: string) => void;

/** A fake ioredis pair: the source duplicates into a subscriber we can drive. */
function fakeRedis(options: { readonly failDuplicate?: boolean } = {}) {
  const handlers: MessageHandler[] = [];
  const subscriber = {
    status: 'ready',
    on: (event: string, handler: (error: Error) => void) => {
      if (event === 'message') handlers.push(handler as unknown as MessageHandler);
      if (event === 'error') subscriber.onError = handler as (error: Error) => void;
      return subscriber;
    },
    onError: (_error: Error): void => undefined,
    connect: async () => undefined,
    subscribe: async () => undefined,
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
    deliver: (message: string) => handlers.forEach((handler) => handler(settingsRealtimeChannel, message)),
  };
}

const message: SettingsRealtimeMessage = {
  version: 1,
  originId: 'instance-a',
  revision: 7,
  entries: [
    {
      key: 'private.readOnlyMode.enabled',
      visibility: 'private',
      occurredAt: '2026-12-05T10:00:00.000Z',
      invalidatesSession: false,
      requestId: 'req-bridge-1',
    },
  ],
};

describe('settings realtime bridge (W3.25, BA-settings-02)', () => {
  beforeEach(() => resetSettingsRealtimeMetricsForTests());

  it('round-trips one message with its revision and entries', () => {
    expect(parseSettingsRealtimeMessage(JSON.stringify(message))).toEqual(message);
  });

  it('reads a message written before W3.57 as a usable invalidation, without an id', () => {
    // Rolling deploy: the old instance does not know the field. The event is still
    // an invalidation — it simply names no request, and the reader says so.
    const legacy = {
      ...message,
      entries: [
        {
          key: 'private.readOnlyMode.enabled',
          visibility: 'private',
          occurredAt: '2026-12-05T10:00:00.000Z',
          invalidatesSession: false,
        },
      ],
    };
    expect(parseSettingsRealtimeMessage(JSON.stringify(legacy))).toEqual({
      ...legacy,
      entries: [{ ...legacy.entries[0], requestId: null }],
    });
  });

  it('rejects anything it does not fully understand', () => {
    const malformed = [
      'not json',
      'null',
      JSON.stringify({ ...message, version: 2 }),
      JSON.stringify({ ...message, originId: '' }),
      JSON.stringify({ ...message, revision: 'seven' }),
      JSON.stringify({ ...message, entries: 'none' }),
      JSON.stringify({ ...message, entries: [{ key: 'x' }] }),
      // W3.57: a present but non-string correlation id is malformed, not a guess.
      JSON.stringify({
        ...message,
        entries: [{ ...message.entries[0], requestId: 42 }],
      }),
    ];
    for (const raw of malformed) {
      expect(parseSettingsRealtimeMessage(raw)).toBeNull();
    }
  });

  it('publishes to the settings channel on a ready client', async () => {
    const publish = jest.fn(async () => 1);
    expect(
      await publishSettingsRealtime({ status: 'ready', publish }, message),
    ).toBe(true);
    expect(publish).toHaveBeenCalledWith(settingsRealtimeChannel, JSON.stringify(message));
    expect(readSettingsRealtimeMetrics()).toMatchObject({ publishAttempts: 1, publishSkipped: 0 });
  });

  it('is fail-open: no client, a reconnecting client, a slow broker or an error', async () => {
    expect(await publishSettingsRealtime(null, message)).toBe(false);
    expect(
      await publishSettingsRealtime({ status: 'reconnecting', publish: jest.fn() }, message),
    ).toBe(false);
    expect(
      await publishSettingsRealtime(
        { status: 'ready', publish: () => new Promise(() => undefined) },
        message,
        10,
      ),
    ).toBe(false);
    expect(
      await publishSettingsRealtime(
        {
          status: 'ready',
          publish: async () => {
            throw new Error('broken pipe');
          },
        },
        message,
      ),
    ).toBe(false);
    // The timeout and the throwing client were attempted; the missing and the
    // reconnecting one were skipped without ever touching the socket.
    expect(readSettingsRealtimeMetrics()).toMatchObject({
      publishAttempts: 2,
      publishSkipped: 2,
    });
  });

  it('applies a remote message and drops the local settings listing first', async () => {
    setSharedSettingsSnapshotTtlMs(60_000);
    const redis = fakeRedis();
    const applied: SettingsRealtimeMessage[] = [];
    const subscription = await startSettingsRealtimeSubscriber({
      source: redis.source,
      logger: { warn: jest.fn() },
      apply: (received) => applied.push(received),
    });

    redis.deliver(JSON.stringify(message));

    expect(applied).toEqual([message]);
    expect(readSettingsRealtimeMetrics().received).toBe(1);
    await subscription.close();
    setSharedSettingsSnapshotTtlMs(5_000);
  });

  it('ignores its own message: the writer already applied it locally', async () => {
    const redis = fakeRedis();
    const applied: SettingsRealtimeMessage[] = [];
    const subscription = await startSettingsRealtimeSubscriber({
      source: redis.source,
      logger: { warn: jest.fn() },
      apply: (received) => applied.push(received),
    });

    redis.deliver(JSON.stringify({ ...message, originId: settingsRealtimeInstanceId }));

    expect(applied).toEqual([]);
    await subscription.close();
  });

  it('counts and skips a message it cannot parse, without applying it', async () => {
    const redis = fakeRedis();
    const applied: SettingsRealtimeMessage[] = [];
    const warn = jest.fn();
    const subscription = await startSettingsRealtimeSubscriber({
      source: redis.source,
      logger: { warn },
      apply: (received) => applied.push(received),
    });

    redis.deliver('{"version":99}');

    expect(applied).toEqual([]);
    expect(readSettingsRealtimeMetrics().rejected).toBe(1);
    expect(warn).toHaveBeenCalledWith('settings_realtime_message_invalid');
    await subscription.close();
  });

  it('stays up when Redis cannot even duplicate the client', async () => {
    const applied: SettingsRealtimeMessage[] = [];
    const subscription = await startSettingsRealtimeSubscriber({
      source: fakeRedis({ failDuplicate: true }).source,
      logger: { warn: jest.fn() },
      apply: (received) => applied.push(received),
    });
    await expect(subscription.close()).resolves.toBeUndefined();
    expect(applied).toEqual([]);
  });
});
