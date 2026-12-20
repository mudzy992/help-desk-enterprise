import type Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { subscribeRedisChannel } from '../../common/redis/subscribe-redis-channel';
import {
  adminConfigDomains,
  type AdminConfigDomain,
  type AdminConfigUpdatedPayload,
} from './admin-config-realtime.types';

/**
 * W1.12 (`BA-xcut-16`): admin configuration changes cross instances.
 *
 * Before this, `AdminConfigRealtimeHub` was a `Set` of listeners inside one process.
 * Admin A renamed a routing rule on instance A: A's sockets got `admin.config.updated`,
 * **B's sockets got nothing** — not late, nothing. An admin whose screen is open on B
 * keeps showing a rule that no longer exists until they reload, which is exactly the
 * class of bug the settings bridge (`W3.25`) closed for `settings.updated`.
 *
 * Same contract as `W3.25` and `W3.69`, deliberately: Redis Pub/Sub is the **fast
 * path, not the truth**. The committed row in PostgreSQL stays authoritative — a broker
 * outage means "B learns at its next load", never "the change is lost".
 *
 * The message carries no configuration content. `AdminConfigUpdatedPayload` is already
 * documented as "who, what domain, which HTTP action, when" — nothing a receiver could
 * leak by broadcasting it, because the receiver broadcasts the same payload locally
 * that it would have broadcast had the request landed on it.
 */
export const adminConfigRealtimeChannel = 'servicedesk:admin-config:updated';

/** One process identity, so a publisher does not rebroadcast its own message. */
export const adminConfigRealtimeInstanceId = randomUUID();

export type AdminConfigRealtimeMessage = {
  readonly version: 1;
  /** Which process published. Receivers skip their own message. */
  readonly originId: string;
  /** The domains + payloads committed on the origin instance. */
  readonly entries: readonly AdminConfigUpdatedPayload[];
};

export type AdminConfigRealtimePublisher = {
  readonly status?: string;
  publish(channel: string, message: string): Promise<unknown>;
};

export type AdminConfigRealtimeMetrics = {
  publishAttempts: number;
  publishSkipped: number;
  received: number;
  rejected: number;
};

const metrics: AdminConfigRealtimeMetrics = {
  publishAttempts: 0,
  publishSkipped: 0,
  received: 0,
  rejected: 0,
};

export function readAdminConfigRealtimeMetrics(): Readonly<AdminConfigRealtimeMetrics> {
  return { ...metrics };
}

export function resetAdminConfigRealtimeMetricsForTests(): void {
  metrics.publishAttempts = 0;
  metrics.publishSkipped = 0;
  metrics.received = 0;
  metrics.rejected = 0;
}

export function encodeAdminConfigRealtimeMessage(
  message: AdminConfigRealtimeMessage,
): string {
  return JSON.stringify(message);
}

// Keep the wire allowlist coupled to the public event contract. A domain added to
// `adminConfigDomains` must not silently work locally while older bridge code rejects it.
const knownDomains: ReadonlySet<string> = new Set<AdminConfigDomain>(adminConfigDomains);

const knownActions: ReadonlySet<string> = new Set(['create', 'update', 'delete']);

/**
 * Parses one message. A message this build does not understand is **rejected**, never
 * guessed — the same rule `W3.25` applies, and for the same reason: a half-understood
 * payload would make every admin screen on the receiving instance announce a change
 * that did not happen in the form it claims.
 *
 * A domain this build does not know is rejected for that reason: the event list is a
 * closed vocabulary (`adminConfigDomains`), and a future domain arriving at an older
 * instance is not something the older instance can broadcast truthfully.
 */
export function parseAdminConfigRealtimeMessage(
  raw: string,
): AdminConfigRealtimeMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const candidate = parsed as Partial<AdminConfigRealtimeMessage>;
  if (candidate.version !== 1) return null;
  if (typeof candidate.originId !== 'string' || candidate.originId.length === 0) {
    return null;
  }
  if (!Array.isArray(candidate.entries)) return null;
  const entries: AdminConfigUpdatedPayload[] = [];
  for (const entry of candidate.entries) {
    if (entry === null || typeof entry !== 'object') return null;
    const payload = entry as Partial<AdminConfigUpdatedPayload>;
    if (typeof payload.domain !== 'string' || !knownDomains.has(payload.domain)) {
      return null;
    }
    if (typeof payload.action !== 'string' || !knownActions.has(payload.action)) {
      return null;
    }
    if (payload.actorUserId !== null && typeof payload.actorUserId !== 'string') {
      return null;
    }
    if (payload.actorName !== null && typeof payload.actorName !== 'string') {
      return null;
    }
    if (typeof payload.occurredAt !== 'string') return null;
    entries.push({
      domain: payload.domain as AdminConfigDomain,
      action: payload.action as AdminConfigUpdatedPayload['action'],
      actorUserId: payload.actorUserId ?? null,
      actorName: payload.actorName ?? null,
      occurredAt: payload.occurredAt,
    });
  }
  return { version: 1, originId: candidate.originId, entries };
}

/**
 * Best-effort cross-instance delivery after the commit. Returns whether the message
 * left this process; `false` is normal (no Redis, a reconnect, a slow broker) and never
 * an error for the caller — an admin mutation must not fail because Redis is down.
 *
 * `status !== 'ready'` is checked before publishing, exactly like `W3.25`: with our
 * bounded Redis client policy (W1.11) an unready publish would be queued and then
 * rejected after ~250 ms, and the admin would wait for it for nothing.
 */
export async function publishAdminConfigRealtime(
  publisher: AdminConfigRealtimePublisher | null | undefined,
  message: AdminConfigRealtimeMessage,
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
        adminConfigRealtimeChannel,
        encodeAdminConfigRealtimeMessage(message),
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

export type AdminConfigRealtimeSubscriberOptions = {
  readonly source: Redis;
  readonly logger: {
    readonly warn: (message: string) => void;
    readonly log?: (message: string) => void;
  };
  /** Applies one remote message locally (hub publish). */
  readonly apply: (message: AdminConfigRealtimeMessage) => void;
  readonly retryDelayMs?: number;
};

/** Subscribes this instance to the admin-config channel. */
export async function startAdminConfigRealtimeSubscriber(
  options: AdminConfigRealtimeSubscriberOptions,
): Promise<{ close: () => Promise<void> }> {
  return subscribeRedisChannel({
    source: options.source,
    channel: adminConfigRealtimeChannel,
    label: 'admin_config_realtime',
    logger: options.logger,
    retryDelayMs: options.retryDelayMs,
    onMessage: (_channel, message) => {
      metrics.received += 1;
      const parsed = parseAdminConfigRealtimeMessage(message);
      if (parsed === null) {
        metrics.rejected += 1;
        options.logger.warn('admin_config_realtime_message_rejected');
        return;
      }
      if (parsed.originId === adminConfigRealtimeInstanceId) {
        // Our own message: the local hub already published it.
        return;
      }
      options.apply(parsed);
    },
  });
}

/**
 * Runs one publish behind the origin-instance check. Exposed for the interceptor so
 * the "did this process already publish it" rule has one spelling.
 */
export function buildAdminConfigRealtimeMessage(
  entries: readonly AdminConfigUpdatedPayload[],
  originId: string = adminConfigRealtimeInstanceId,
): AdminConfigRealtimeMessage {
  return { version: 1, originId, entries };
}
