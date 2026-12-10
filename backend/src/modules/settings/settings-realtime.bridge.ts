import type Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { subscribeRedisChannel } from '../../common/redis/subscribe-redis-channel';
import { invalidateSharedSettingsSnapshot } from './settings-snapshot';
import type { SettingsUpdatedRealtimePayload } from './settings-realtime.types';

/**
 * W3.25 (`BA-settings-02`): settings changes cross instances.
 *
 * Before this, `SettingsRealtimeHub` was a `Set` of listeners inside one process
 * and the shared settings listing was a `WeakMap` in the same process. Instance A
 * switched read-only mode on, A's sockets got `settings.updated`, and B kept both
 * its cached policy and its silent sockets until its 5-second TTL expired — or
 * forever, for a socket that only listens.
 *
 * Redis Pub/Sub is the **fast path, not the truth**: the row and the revision in
 * PostgreSQL remain authoritative (`settings-revision.ts`), so a broker outage
 * only means "B notices on its next TTL/refresh, not in milliseconds". Publishing
 * is fail-open (a settings save must never fail because Redis is down) and the
 * subscriber retries through `subscribeRedisChannel`, which already exists for
 * exactly this failure mode.
 */
export const settingsRealtimeChannel = 'servicedesk:settings:updated';

/** One process identity, so the publisher does not rebroadcast its own message. */
export const settingsRealtimeInstanceId = randomUUID();

export type SettingsRealtimeMessage = {
  readonly version: 1;
  /** Which process committed the change. Receivers skip their own message. */
  readonly originId: string;
  /** The settings revision the commit produced; equal on every instance. */
  readonly revision: number;
  /** Everything a local socket needs, already filtered by `shouldBroadcastSetting`. */
  readonly entries: readonly SettingsUpdatedRealtimePayload[];
};

export type SettingsRealtimePublisher = {
  readonly status?: string;
  publish(channel: string, message: string): Promise<unknown>;
};

export type SettingsRealtimeMetrics = {
  publishAttempts: number;
  publishSkipped: number;
  received: number;
  rejected: number;
};

const metrics: SettingsRealtimeMetrics = {
  publishAttempts: 0,
  publishSkipped: 0,
  received: 0,
  rejected: 0,
};

export function readSettingsRealtimeMetrics(): Readonly<SettingsRealtimeMetrics> {
  return { ...metrics };
}

export function resetSettingsRealtimeMetricsForTests(): void {
  metrics.publishAttempts = 0;
  metrics.publishSkipped = 0;
  metrics.received = 0;
  metrics.rejected = 0;
}

export function encodeSettingsRealtimeMessage(
  message: SettingsRealtimeMessage,
): string {
  return JSON.stringify(message);
}

/**
 * Parses one message. A message this build does not understand is **rejected**,
 * never guessed: the fallback is the durable revision, and a half-understood
 * payload could otherwise apply a wrong policy.
 */
export function parseSettingsRealtimeMessage(
  raw: string,
): SettingsRealtimeMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const candidate = parsed as Partial<SettingsRealtimeMessage>;
  if (candidate.version !== 1) return null;
  if (typeof candidate.originId !== 'string' || candidate.originId.length === 0) {
    return null;
  }
  if (typeof candidate.revision !== 'number' || !Number.isFinite(candidate.revision)) {
    return null;
  }
  if (!Array.isArray(candidate.entries)) return null;
  const entries: SettingsUpdatedRealtimePayload[] = [];
  for (const entry of candidate.entries) {
    if (entry === null || typeof entry !== 'object') return null;
    const payload = entry as Partial<SettingsUpdatedRealtimePayload>;
    if (
      typeof payload.key !== 'string' ||
      typeof payload.visibility !== 'string' ||
      typeof payload.occurredAt !== 'string' ||
      typeof payload.invalidatesSession !== 'boolean'
    ) {
      return null;
    }
    /*
      W3.57 (`BA-settings-07`): the correlation id is carried across instances
      too. It is read leniently — a message from a build that predates the field
      is still a usable invalidation, it simply names no request — but a present
      value that is not a string is a malformed message, not a guess.
    */
    const requestId = payload.requestId;
    if (requestId !== undefined && requestId !== null && typeof requestId !== 'string') {
      return null;
    }
    entries.push({
      key: payload.key,
      visibility: payload.visibility,
      occurredAt: payload.occurredAt,
      invalidatesSession: payload.invalidatesSession,
      requestId: typeof requestId === 'string' && requestId.length > 0 ? requestId : null,
    });
  }
  return {
    version: 1,
    originId: candidate.originId,
    revision: candidate.revision,
    entries,
  };
}

/**
 * Best-effort cross-instance delivery after the commit. Returns whether the
 * message left this process; `false` is normal (no Redis, a reconnect, a slow
 * broker) and never an error for the caller.
 */
export async function publishSettingsRealtime(
  publisher: SettingsRealtimePublisher | null | undefined,
  message: SettingsRealtimeMessage,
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
        settingsRealtimeChannel,
        encodeSettingsRealtimeMessage(message),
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

export type SettingsRealtimeSubscriberOptions = {
  readonly source: Redis;
  readonly logger: {
    readonly warn: (message: string) => void;
    readonly log?: (message: string) => void;
  };
  /** Applies one remote message locally (hub publish + snapshot invalidation). */
  readonly apply: (message: SettingsRealtimeMessage) => void;
  readonly retryDelayMs?: number;
};

/**
 * Subscribes this instance to the settings channel. Every message from another
 * instance drops the shared listing before it is applied — the local sockets and
 * the local cache must fall together, otherwise one request could still answer
 * with the value that the event just announced as changed.
 */
export async function startSettingsRealtimeSubscriber(
  options: SettingsRealtimeSubscriberOptions,
): Promise<{ close: () => Promise<void> }> {
  return subscribeRedisChannel({
    source: options.source,
    channel: settingsRealtimeChannel,
    label: 'settings_realtime',
    logger: options.logger,
    retryDelayMs: options.retryDelayMs,
    onMessage: (_channel, message) => {
      const parsed = parseSettingsRealtimeMessage(message);
      if (parsed === null) {
        metrics.rejected += 1;
        options.logger.warn('settings_realtime_message_invalid');
        return;
      }
      if (parsed.originId === settingsRealtimeInstanceId) {
        // This process already applied it locally at commit time.
        return;
      }
      metrics.received += 1;
      invalidateSharedSettingsSnapshot();
      try {
        options.apply(parsed);
      } catch (error) {
        options.logger.warn(
          `settings_realtime_apply_failed type=${error instanceof Error ? error.name : 'unknown'}`,
        );
      }
    },
  });
}
