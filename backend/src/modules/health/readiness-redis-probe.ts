import type Redis from 'ioredis';

export const readinessRedisProbeCommandTimeoutGraceMs = 250;

type ReadinessRedisProbeOptions = {
  /** BullMQ must receive raw Redis keys; direct health reads keep the source prefix. */
  readonly keyPrefix?: 'inherit' | 'none';
};

/**
 * Runs one health operation on an owned Redis socket instead of the application's
 * shared connection. Timeout abort closes that socket, rejects its pending command
 * queue and prevents the cancelled operation from being retried by another caller.
 */
export async function withReadinessRedisProbe<T>(
  source: Redis,
  signal: AbortSignal,
  timeoutMs: number,
  work: (client: Redis) => Promise<T>,
  options: ReadinessRedisProbeOptions = {},
): Promise<T> {
  const client = source.duplicate({
    keyPrefix: options.keyPrefix === 'none' ? undefined : source.options.keyPrefix,
    connectTimeout: timeoutMs,
    // The AbortSignal closes the socket at `timeoutMs`; this is a final per-command
    // ceiling in case this adapter is used without the outer withTimeout helper.
    commandTimeout: timeoutMs + readinessRedisProbeCommandTimeoutGraceMs,
    // A health request is not a durable worker. Drop its pending commands on the
    // first reconnect cycle; BullMQ's shared worker connection keeps its own policy.
    maxRetriesPerRequest: 0,
  });
  // This owned probe connection must never emit an unhandled ioredis error or log
  // the raw host/transport message to the process output.
  client.on('error', () => undefined);

  const cancel = () => client.disconnect();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    await client.connect();
    signal.throwIfAborted();
    return await work(client);
  } finally {
    signal.removeEventListener('abort', cancel);
    client.disconnect();
  }
}
