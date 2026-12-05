import type Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { subscribeRedisChannel } from '../../common/redis/subscribe-redis-channel';
import { invalidateConfigurationCaches } from '../settings/invalidate-configuration-caches';

/**
 * W3.69 (`BA-config-versioning-17`): the fast path that tells the other instances a
 * configuration apply was committed.
 *
 * Redis Pub/Sub is the **fast path, not the truth** — the same contract `W3.25` uses for
 * single setting saves. The truth is the committed outbox row plus the `ConfigRevision`
 * counter (`configuration-invalidation.ts`): the dispatcher delivers the row, and even if
 * this channel is silent (broker down, reconnect, an instance started after the message)
 * every instance still converges when its own cache TTL expires or when the dispatcher's
 * delivery reaches it.
 *
 * The message carries no configuration content and no domains: what a receiver does is
 * "drop everything you cached about configuration", which is correct for every domain and
 * cannot leak a value.
 */
export const configurationInvalidationChannel =
  'servicedesk:configuration:invalidated';

/** One process identity, so a publisher does not reapply its own message. */
export const configurationInvalidationInstanceId = randomUUID();

export type ConfigurationInvalidationMessage = {
  readonly version: 1;
  readonly originId: string;
  /** The `ConfigRevision` the apply committed; equal on every instance. */
  readonly revision: number;
};

export type ConfigurationInvalidationMetrics = {
  publishAttempts: number;
  publishSkipped: number;
  received: number;
  rejected: number;
};

const metrics: ConfigurationInvalidationMetrics = {
  publishAttempts: 0,
  publishSkipped: 0,
  received: 0,
  rejected: 0,
};

export function readConfigurationInvalidationMetrics(): Readonly<ConfigurationInvalidationMetrics> {
  return { ...metrics };
}

export function resetConfigurationInvalidationMetricsForTests(): void {
  metrics.publishAttempts = 0;
  metrics.publishSkipped = 0;
  metrics.received = 0;
  metrics.rejected = 0;
}

export function encodeConfigurationInvalidationMessage(
  message: ConfigurationInvalidationMessage,
): string {
  return JSON.stringify(message);
}

/**
 * A message this build does not understand is **rejected**, never guessed: the fallback
 * is the durable outbox row, and acting on a half-understood payload would mean clearing
 * caches for a reason nobody can name.
 */
export function parseConfigurationInvalidationMessage(
  raw: string,
): ConfigurationInvalidationMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const candidate = parsed as Partial<ConfigurationInvalidationMessage>;
  if (candidate.version !== 1) return null;
  if (typeof candidate.originId !== 'string' || candidate.originId.length === 0) {
    return null;
  }
  if (
    typeof candidate.revision !== 'number' ||
    !Number.isInteger(candidate.revision) ||
    candidate.revision < 1
  ) {
    return null;
  }
  return {
    version: 1,
    originId: candidate.originId,
    revision: candidate.revision,
  };
}

export type ConfigurationInvalidationPublisher = {
  readonly status?: string;
  publish(channel: string, message: string): Promise<unknown>;
};

/**
 * Best-effort delivery to the other instances. Returns whether the message left this
 * process; `false` is normal (no Redis, a reconnect, a slow broker) and never an error
 * for the caller - the outbox row is what guarantees delivery.
 */
export async function publishConfigurationInvalidation(
  publisher: ConfigurationInvalidationPublisher | null | undefined,
  message: ConfigurationInvalidationMessage,
  timeoutMs = 500,
): Promise<boolean> {
  if (
    publisher === null ||
    publisher === undefined ||
    typeof publisher.publish !== 'function' ||
    publisher.status !== 'ready'
  ) {
    metrics.publishSkipped += 1;
    return false;
  }
  metrics.publishAttempts += 1;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      publisher.publish(
        configurationInvalidationChannel,
        encodeConfigurationInvalidationMessage(message),
      ),
      new Promise<'timeout'>((resolve) => {
        timeout = setTimeout(() => resolve('timeout'), timeoutMs);
        timeout.unref?.();
      }),
    ]);
    return result !== 'timeout';
  } catch {
    return false;
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

export type ConfigurationInvalidationSubscriberOptions = {
  readonly source: Redis;
  readonly logger: {
    readonly warn: (message: string) => void;
    readonly log?: (message: string) => void;
  };
  readonly retryDelayMs?: number;
};

/**
 * Subscribes this instance to the channel. Every message from another instance drops
 * this instance's configuration caches **before** anything else can read them - the
 * listing, the OU catalogue and the actor-group catalogue fall together, because an apply
 * can change all three.
 */
export async function startConfigurationInvalidationSubscriber(
  options: ConfigurationInvalidationSubscriberOptions,
): Promise<{ close: () => Promise<void> }> {
  return subscribeRedisChannel({
    source: options.source,
    channel: configurationInvalidationChannel,
    label: 'configuration_invalidation',
    logger: options.logger,
    retryDelayMs: options.retryDelayMs,
    onMessage: (_channel, message) => {
      const parsed = parseConfigurationInvalidationMessage(message);
      if (parsed === null) {
        metrics.rejected += 1;
        options.logger.warn('configuration_invalidation_message_invalid');
        return;
      }
      if (parsed.originId === configurationInvalidationInstanceId) {
        // This process already dropped its caches at commit time.
        return;
      }
      metrics.received += 1;
      try {
        invalidateConfigurationCaches();
        options.logger.log?.(
          `configuration_invalidation_received revision=${parsed.revision} origin=${parsed.originId}`,
        );
      } catch (error) {
        options.logger.warn(
          `configuration_invalidation_apply_failed type=${error instanceof Error ? error.name : 'unknown'}`,
        );
      }
    },
  });
}
