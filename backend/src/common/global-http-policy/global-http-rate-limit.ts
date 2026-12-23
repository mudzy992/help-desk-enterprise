import { createHmac, randomBytes } from 'node:crypto';
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import type Redis from 'ioredis';
import {
  RedisCircuitBreaker,
  RedisCircuitOpenError,
  withRedisBreaker,
} from '../redis/redis-client-contract';
import { redisTokens } from '../redis/redis.tokens';
import {
  defaultGlobalHttpRateLimitConfiguration,
  globalHttpRateLimitCardinality,
  globalHttpRateLimitTokens,
  healthHttpRateLimitWindowSeconds,
  type GlobalHttpRateLimitConfiguration,
} from './global-http-rate-limit.configuration';

export type GlobalHttpRateLimitHit = {
  readonly count: number;
  readonly overflowed: boolean;
};

export type GlobalHttpRateLimitStoreOptions = {
  readonly expiresAtMs: number;
  readonly ttlSeconds: number;
  readonly maximumTrackedClients: number;
  /** Counts saturate at limit + 1; blocked traffic cannot grow counters forever. */
  readonly maximumCount: number;
};

export type GlobalHttpRateLimitStore = {
  hit(
    windowKey: string,
    clientFingerprint: string,
    options: GlobalHttpRateLimitStoreOptions,
  ): Promise<GlobalHttpRateLimitHit>;
};

export type GlobalHttpRateLimitDecision = {
  readonly allowed: boolean;
  readonly retryAfterSeconds?: number;
};

export type GlobalHttpRateLimitWindow = {
  readonly key: string;
  readonly index: number;
  readonly retryAfterSeconds: number;
  readonly expiresAtMs: number;
  readonly ttlSeconds: number;
};

const keyDomain = 'help-desk-enterprise:global-http-rate-limit:ip:v1\0';
const overflowField = '__w116_overflow__';
const cardinalityWarningIntervalMs = 60_000;
const memoryCleanupIntervalMs = 1_000;

/**
 * The address digest is a Redis hash field, not a Redis key. ioredis applies the
 * deployment's REDIS_KEY_PREFIX to the shared window key passed to EVAL.
 */
export function globalHttpRateLimitClientFingerprint(
  ip: string,
  keySecret: Buffer,
): string {
  const normalized = ip.trim().toLowerCase() || 'unknown';
  return createHmac('sha256', keySecret)
    .update(keyDomain)
    .update(normalized)
    .digest('hex');
}

/**
 * One shared hash key per fixed window keeps Redis key cardinality constant.
 * Window duration is part of the name so a rollout that changes the configured
 * window cannot reinterpret counters from a different duration.
 */
export function globalHttpRateLimitWindowKey(
  windowSeconds: number,
  windowIndex: number,
): string {
  return `global-http:rate:ip:v1:${windowSeconds}:${windowIndex}`;
}

/** UTC-aligned fixed-window identity, retry boundary and bounded Redis TTL. */
export function resolveGlobalHttpRateLimitWindow(
  nowMs: number,
  windowSeconds: number,
): GlobalHttpRateLimitWindow {
  const windowMs = windowSeconds * 1_000;
  const index = Math.floor(nowMs / windowMs);
  const endAtMs = (index + 1) * windowMs;
  const expiresAtMs =
    endAtMs + globalHttpRateLimitCardinality.redisKeyExpiryGraceSeconds * 1_000;
  return {
    key: globalHttpRateLimitWindowKey(windowSeconds, index),
    index,
    retryAfterSeconds: Math.max(1, Math.ceil((endAtMs - nowMs) / 1_000)),
    expiresAtMs,
    ttlSeconds: Math.max(1, Math.ceil((expiresAtMs - nowMs) / 1_000)),
  };
}

/** Dedicated Redis namespace for the stricter health quota, in addition to the shared API quota. */
export function healthHttpRateLimitWindowKey(windowIndex: number): string {
  return `global-http:rate:health-ip:v1:${healthHttpRateLimitWindowSeconds}:${windowIndex}`;
}

export function resolveHealthHttpRateLimitWindow(
  nowMs: number,
): GlobalHttpRateLimitWindow {
  const window = resolveGlobalHttpRateLimitWindow(
    nowMs,
    healthHttpRateLimitWindowSeconds,
  );
  return { ...window, key: healthHttpRateLimitWindowKey(window.index) };
}

/**
 * Fixed-window process-local fallback. It is intentionally capped below the
 * Redis hash field budget. Once full, new identities share one conservative
 * overflow counter for the current window; the map itself never exceeds its cap.
 * Expired entries are swept at most once per second, so a unique-IP flood cannot
 * force a full-map scan on every fallback request.
 */
export function createMemoryGlobalHttpRateLimitStore(
  options: {
    readonly now?: () => number;
    readonly maximumEntries?: number;
  } = {},
): GlobalHttpRateLimitStore {
  const now = options.now ?? Date.now;
  const maximumEntries =
    options.maximumEntries ??
    globalHttpRateLimitCardinality.maximumProcessLocalEntries;
  const entries = new Map<
    string,
    { count: number; expiresAtMs: number }
  >();
  let overflow: {
    readonly windowKey: string;
    count: number;
    readonly expiresAtMs: number;
  } | null = null;
  let lastCleanupAtMs = Number.NEGATIVE_INFINITY;

  return {
    hit: async (windowKey, clientFingerprint, hitOptions) => {
      const timestamp = now();
      const identityKey = `${windowKey}\0${clientFingerprint}`;
      let entry = entries.get(identityKey);
      if (entry !== undefined && entry.expiresAtMs <= timestamp) {
        entries.delete(identityKey);
        entry = undefined;
      }

      if (
        entry === undefined &&
        entries.size >= maximumEntries &&
        timestamp - lastCleanupAtMs >= memoryCleanupIntervalMs
      ) {
        lastCleanupAtMs = timestamp;
        for (const [key, candidate] of entries) {
          if (candidate.expiresAtMs <= timestamp) entries.delete(key);
        }
        entry = entries.get(identityKey);
      }

      if (entry === undefined && entries.size >= maximumEntries) {
        if (
          overflow === null ||
          overflow.windowKey !== windowKey ||
          overflow.expiresAtMs <= timestamp
        ) {
          overflow = {
            windowKey,
            count: 0,
            expiresAtMs: hitOptions.expiresAtMs,
          };
        }
        overflow.count = Math.min(
          overflow.count + 1,
          hitOptions.maximumCount,
        );
        return { count: overflow.count, overflowed: true };
      }

      if (entry === undefined) {
        entry = { count: 0, expiresAtMs: hitOptions.expiresAtMs };
        entries.set(identityKey, entry);
      }
      entry.count = Math.min(entry.count + 1, hitOptions.maximumCount);
      return { count: entry.count, overflowed: false };
    },
  };
}

/** Atomic fixed-window hash increment with a hard field-cardinality ceiling. */
export function createRedisGlobalHttpRateLimitStore(
  redis: Pick<Redis, 'eval'>,
): GlobalHttpRateLimitStore {
  const incrementWithExpiryAndFieldCap = [
    'local client = ARGV[1]',
    'local overflow = ARGV[2]',
    'local maximum_clients = tonumber(ARGV[3])',
    'local maximum_count = tonumber(ARGV[4])',
    'local ttl_seconds = tonumber(ARGV[5])',
    'local field = client',
    'local overflowed = 0',
    'if redis.call(\'HEXISTS\', KEYS[1], client) == 0 then',
    '  local tracked = redis.call(\'HLEN\', KEYS[1]) - redis.call(\'HEXISTS\', KEYS[1], overflow)',
    '  if tracked >= maximum_clients then field = overflow; overflowed = 1 end',
    'end',
    'local current = tonumber(redis.call(\'HGET\', KEYS[1], field) or \'0\')',
    'local count = current',
    'if current < maximum_count then count = redis.call(\'HINCRBY\', KEYS[1], field, 1) end',
    'if redis.call(\'TTL\', KEYS[1]) < 0 then redis.call(\'EXPIRE\', KEYS[1], ttl_seconds) end',
    'return {count, overflowed}',
  ].join('\n');

  return {
    hit: async (windowKey, clientFingerprint, hitOptions) => {
      const raw = await redis.eval(
        incrementWithExpiryAndFieldCap,
        1,
        windowKey,
        clientFingerprint,
        overflowField,
        String(hitOptions.maximumTrackedClients),
        String(hitOptions.maximumCount),
        String(hitOptions.ttlSeconds),
      );
      if (!Array.isArray(raw) || raw.length < 2) {
        throw new Error('global_http_rate_limit_invalid_redis_result');
      }
      const count = Number(raw[0]);
      const overflowed = Number(raw[1]);
      if (
        !Number.isSafeInteger(count) ||
        count < 1 ||
        (overflowed !== 0 && overflowed !== 1)
      ) {
        throw new Error('global_http_rate_limit_invalid_redis_result');
      }
      return { count, overflowed: overflowed === 1 };
    },
  };
}

export function createGlobalHttpRateLimitUnavailableException(): HttpException {
  return new HttpException(
    {
      code: 'GLOBAL_HTTP_RATE_LIMIT_UNAVAILABLE',
      message: 'Request processing is temporarily unavailable',
      details: { retryAfterSeconds: 30 },
    },
    HttpStatus.SERVICE_UNAVAILABLE,
  );
}

/**
 * One global per-source budget for every HTTP request. Redis is the shared
 * authority when healthy. During a Redis outage, each replica continues with a
 * smaller bounded local map and emits an explicit degraded/recovered log signal;
 * local fallback never claims to preserve the cluster-wide budget.
 */
@Injectable()
export class GlobalHttpRateLimiter {
  private readonly logger = new Logger(GlobalHttpRateLimiter.name);
  private readonly memoryStore = createMemoryGlobalHttpRateLimitStore();
  private readonly healthMemoryStore = createMemoryGlobalHttpRateLimitStore({
    maximumEntries:
      globalHttpRateLimitCardinality.maximumHealthProcessLocalEntries,
  });
  private readonly redisStore: GlobalHttpRateLimitStore | null;
  private readonly configuration: GlobalHttpRateLimitConfiguration;
  private readonly keySecret: Buffer;
  private readonly redisBreaker = new RedisCircuitBreaker();
  private degraded = false;
  private lastCardinalityWarningAt = Number.NEGATIVE_INFINITY;

  constructor(
    @Optional() @Inject(redisTokens.client) redis?: Redis,
    @Optional()
    @Inject(globalHttpRateLimitTokens.configuration)
    configuration?: GlobalHttpRateLimitConfiguration,
  ) {
    this.configuration =
      configuration ?? defaultGlobalHttpRateLimitConfiguration;
    this.keySecret = this.configuration.keySecret ?? randomBytes(32);

    if (!this.configuration.enabled) {
      this.redisStore = null;
      this.logger.warn(
        'global_http_rate_limit_enabled=false break_glass=true',
      );
      return;
    }

    if (redis === undefined || redis === null) {
      this.redisStore = null;
      this.markDegraded('redis_client_missing');
      return;
    }
    if (this.configuration.keySecret === null) {
      // A random process key protects local identity hashes, but cannot produce
      // shared Redis fields across replicas. Do not claim a distributed budget.
      this.redisStore = null;
      this.markDegraded('shared_hmac_secret_missing');
      return;
    }
    this.redisStore = createRedisGlobalHttpRateLimitStore(redis);
  }

  storeState(): 'redis' | 'process_local' | 'disabled' {
    if (!this.configuration.enabled) return 'disabled';
    return this.redisStore !== null && !this.degraded
      ? 'redis'
      : 'process_local';
  }

  async consume(ip: string): Promise<GlobalHttpRateLimitDecision> {
    return this.consumeAt(ip, Date.now());
  }

  async consumeHealth(ip: string): Promise<GlobalHttpRateLimitDecision> {
    return this.consumeHealthAt(ip, Date.now());
  }

  private async consumeAt(
    ip: string,
    nowMs: number,
  ): Promise<GlobalHttpRateLimitDecision> {
    const configuration = this.configuration;
    if (!configuration.enabled) return { allowed: true };
    return this.consumeBudgetAt(
      ip,
      resolveGlobalHttpRateLimitWindow(nowMs, configuration.windowSeconds),
      configuration.requestsPerWindow,
      globalHttpRateLimitCardinality.maximumTrackedClientsPerRedisWindow,
      this.memoryStore,
      'global',
    );
  }

  private async consumeHealthAt(
    ip: string,
    nowMs: number,
  ): Promise<GlobalHttpRateLimitDecision> {
    const configuration = this.configuration;
    if (!configuration.enabled) return { allowed: true };
    return this.consumeBudgetAt(
      ip,
      resolveHealthHttpRateLimitWindow(nowMs),
      configuration.healthRequestsPerWindow,
      globalHttpRateLimitCardinality.maximumTrackedHealthClientsPerRedisWindow,
      this.healthMemoryStore,
      'health',
    );
  }

  private async consumeBudgetAt(
    ip: string,
    window: GlobalHttpRateLimitWindow,
    requestsPerWindow: number,
    maximumTrackedClients: number,
    memoryStore: GlobalHttpRateLimitStore,
    scope: 'global' | 'health',
  ): Promise<GlobalHttpRateLimitDecision> {
    const clientFingerprint = globalHttpRateLimitClientFingerprint(
      ip,
      this.keySecret,
    );
    const hitOptions: GlobalHttpRateLimitStoreOptions = {
      expiresAtMs: window.expiresAtMs,
      ttlSeconds: window.ttlSeconds,
      maximumTrackedClients,
      maximumCount: requestsPerWindow + 1,
    };
    const hit = await this.hit(
      window.key,
      clientFingerprint,
      hitOptions,
      memoryStore,
      scope,
    );
    if (hit.count > requestsPerWindow) {
      return {
        allowed: false,
        retryAfterSeconds: window.retryAfterSeconds,
      };
    }
    return { allowed: true };
  }

  private async hit(
    windowKey: string,
    clientFingerprint: string,
    hitOptions: GlobalHttpRateLimitStoreOptions,
    memoryStore: GlobalHttpRateLimitStore,
    scope: 'global' | 'health',
  ): Promise<GlobalHttpRateLimitHit> {
    if (this.redisStore !== null) {
      try {
        const hit = await withRedisBreaker(
          () => this.redisStore!.hit(windowKey, clientFingerprint, hitOptions),
          {
            breaker: this.redisBreaker,
            onSkipped: () => this.markDegraded('redis_circuit_open'),
            onFailure: (error) => this.markDegraded(errorName(error)),
          },
        );
        this.markRecovered();
        if (hit.overflowed) this.warnCardinalityOverflow('redis', scope);
        return hit;
      } catch (error) {
        if (error instanceof RedisCircuitOpenError) {
          this.markDegraded('redis_circuit_open');
        }
      }
    }

    try {
      const hit = await memoryStore.hit(
        windowKey,
        clientFingerprint,
        hitOptions,
      );
      if (hit.overflowed) this.warnCardinalityOverflow('process_local', scope);
      return hit;
    } catch {
      throw createGlobalHttpRateLimitUnavailableException();
    }
  }

  private markDegraded(reason: string): void {
    if (this.degraded) return;
    this.degraded = true;
    this.logger.warn(
      `global_http_rate_limit_store=degraded fallback=process_local shared_budget=false scope=ip reason=${reason}`,
    );
  }

  private markRecovered(): void {
    if (!this.degraded) return;
    this.degraded = false;
    this.logger.log(
      'global_http_rate_limit_store=recovered backend=redis shared_budget=true scope=ip',
    );
  }

  private warnCardinalityOverflow(
    backend: 'redis' | 'process_local',
    scope: 'global' | 'health',
  ): void {
    const now = Date.now();
    if (now - this.lastCardinalityWarningAt < cardinalityWarningIntervalMs) {
      return;
    }
    this.lastCardinalityWarningAt = now;
    const maximum = scope === 'health'
      ? backend === 'redis'
        ? globalHttpRateLimitCardinality.maximumTrackedHealthClientsPerRedisWindow
        : globalHttpRateLimitCardinality.maximumHealthProcessLocalEntries
      : backend === 'redis'
        ? globalHttpRateLimitCardinality.maximumTrackedClientsPerRedisWindow
        : globalHttpRateLimitCardinality.maximumProcessLocalEntries;
    this.logger.warn(
      `global_http_rate_limit_cardinality=overflow backend=${backend} scope=${scope} maximum_tracked_clients=${maximum} unknown_clients=shared_bucket`,
    );
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
