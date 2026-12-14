/**
 * W1.11 (`BA-xcut-15`): the reconnect / offline-queue / circuit-breaker contract.
 *
 * What the audit said was missing, in one sentence each:
 *
 *   * "reconnect/backoff ... nije kompletan eksplicitni ugovor" — the shared client
 *     was built with ioredis defaults and nothing named the retry behaviour, so the
 *     behaviour that production actually had was whatever ioredis ships (20 retries
 *     per request, default backoff, no cap on the wait per command).
 *   * "offline queue ... nije kompletan eksplicitni ugovor" — the queue stayed at
 *     ioredis's default `true` and nothing bounded how long a queued command waited:
 *     `maxRetriesPerRequest` defaulted to 20 over an uncapped backoff. Measured on a
 *     closed port, `GET` rejected after **10.5 s** — so every fail-open branch in the
 *     product (a `try`/`catch` around a Redis call: the login limiter that must never
 *     lock anyone out on an outage, the authz read whose fallback is PostgreSQL, the
 *     invalidation publish) only got to run after ten seconds of waiting. The queue is
 *     kept on purpose (see below); what changes is that the wait is bounded.
 *   * "circuit-breaker ... nije kompletan eksplicitni ugovor" — after a failure
 *     every single request paid the full wait again. There was no state that says
 *     "we already know Redis is down; try again in N seconds".
 *
 * This module is the spelling of all three. It is deliberately a *policy object*,
 * not a wrapper around ioredis: the client keeps being a plain ioredis client, so
 * `duplicate()`, BullMQ connections and the TLS contract (W1.3) are untouched. What
 * changes is that the options are now stated here, tested here, and the breaker has
 * a state the operator can read.
 */

/**
 * Ceiling for one command on the shared application client.
 *
 * Measured on a client whose Redis went away (`127.0.0.1:6379` closed): with ioredis
 * defaults — offline queue on, `maxRetriesPerRequest: 20`, default backoff — `GET`
 * rejected after **10.5 s**. Every fail-open branch in the product (`try`/`catch`
 * around a Redis call) therefore turned an outage into a ~10 s wait per request
 * before taking its fallback, which is the opposite of what
 * `ops/runbook/redis-down.md` tells the operator to expect.
 *
 * `commandTimeout` bounds that wait without touching the healthy path: a command that
 * answers in milliseconds never sees it. The fallback is what makes a short ceiling
 * safe — PostgreSQL, the in-memory limiter, the recomputed summary.
 */
export const redisCommandTimeoutMs = 1_500;
/**
 * Attempts per command before ioredis gives up and the caller's `catch` runs.
 *
 * Read together with `redisCommandTimeoutMs`: the ioredis counter is per *connection
 * attempt cycle* (`retryAttempts % (maxRetriesPerRequest + 1)`), so the timeout is
 * what actually bounds the wait and this bounds how many reconnects a command rides
 * along for. `1` means "one reconnect attempt, then reject" — ordinary reconnect
 * races still succeed, a dead server is not waited on.
 */
export const redisMaxRetriesPerRequest = 1;
/** First reconnect delay; the delay doubles from here. */
export const redisReconnectInitialDelayMs = 250;
/** Ceiling for the reconnect delay — the runbook's 30 s subscription retry is slower. */
export const redisReconnectMaxDelayMs = 5_000;
/** How long a broken connection is remembered before the next attempt is allowed. */
export const redisBreakerOpenMs = 5_000;
/** Ceiling for the socket-level connect attempt itself. */
export const redisConnectTimeoutMs = 5_000;

/**
 * The reconnect schedule, as a pure function so the shape is a fact of the build
 * rather than a property of a running client.
 *
 * `times` is 1-based (ioredis calls `retryStrategy(++retryAttempts)`), so the first
 * retry waits `initialDelayMs`. The cap matters: without it the delay grows without
 * bound and an instance that survived an outage waits minutes before noticing that
 * Redis came back. Returning `null` from ioredis's strategy stops reconnecting
 * altogether — we never do: the runbook's recovery path is "Redis comes back and
 * the instance notices on its own", not "redeploy".
 */
export function redisReconnectDelayMs(
  times: number,
  options: { readonly initialDelayMs?: number; readonly maxDelayMs?: number } = {},
): number {
  const initial = options.initialDelayMs ?? redisReconnectInitialDelayMs;
  const max = options.maxDelayMs ?? redisReconnectMaxDelayMs;
  if (!Number.isFinite(times) || times < 1) return initial;
  // 2^(times-1) overflows to Infinity for large attempt counts; min() keeps the cap.
  return Math.min(max, initial * 2 ** (times - 1));
}

/**
 * Options for the shared application client (cache, pub/sub, limiters).
 *
 * Two decisions are stated here that were previously ioredis defaults:
 *
 * 1. **A bounded wait.** `commandTimeout` + `maxRetriesPerRequest: 1` turn the
 *    measured 10.5 s stall into ~250 ms–1.5 s, which is the difference between "the
 *    authz read falls back to PostgreSQL" and "the user waited ten seconds for a
 *    cache that was never going to answer".
 *
 * 2. **The offline queue stays on, deliberately.** `enableOfflineQueue: false`
 *    would reject a command issued while the socket is not *yet* writable — and with
 *    `lazyConnect: true` that includes the very first command of a healthy process
 *    (measured: rejected after 2 ms, status `connecting`). It would also drop a
 *    command issued during a 200 ms reconnect blob, which is a real regression. The
 *    queue is not the problem; an unbounded queue is, and the timeout bounds it.
 *
 * The Redis adapter is the one caller that needs the opposite of the ceiling, so it
 * asks for `redisClientPolicyOptions({ forRealtimeAdapter: true })` — see there.
 */
export function redisClientPolicyOptions(
  options: { readonly forRealtimeAdapter?: boolean } = {},
): {
  readonly maxRetriesPerRequest: number;
  readonly commandTimeout?: number;
  readonly connectTimeout: number;
  readonly retryStrategy: (times: number) => number;
} {
  if (options.forRealtimeAdapter === true) {
    /*
      The adapter's publish/subscribe clients are long-lived and their commands are
      not request-scoped: a PUBLISH that lands 200 ms late during a reconnect is a
      delivered event, not a slow page load. A 1.5 s ceiling there would turn every
      reconnect into dropped cross-instance emits, and the module's own health probe
      (15 s cadence, 2 s deadline) is what reports adapter health, not a per-command
      timeout. Same reconnect schedule, no per-command ceiling.
    */
    return {
      maxRetriesPerRequest: redisMaxRetriesPerRequest,
      connectTimeout: redisConnectTimeoutMs,
      retryStrategy: redisReconnectDelayMs,
    };
  }
  return {
    maxRetriesPerRequest: redisMaxRetriesPerRequest,
    commandTimeout: redisCommandTimeoutMs,
    connectTimeout: redisConnectTimeoutMs,
    retryStrategy: redisReconnectDelayMs,
  };
}

/**
 * BullMQ needs the opposite of the above and that is deliberate: a worker that is
 * mid-job must wait for Redis to come back rather than drop the job, so its
 * connection keeps `maxRetriesPerRequest: null` (the package's requirement) and the
 * default offline queue. Only the reconnect schedule is stated explicitly.
 */
export function bullMqRedisPolicyOptions(): {
  readonly maxRetriesPerRequest: null;
  readonly retryStrategy: (times: number) => number;
} {
  return {
    maxRetriesPerRequest: null,
    retryStrategy: redisReconnectDelayMs,
  };
}

export type RedisBreakerState = {
  /** `closed` — normal operation; `open` — Redis is known to be failing right now. */
  readonly state: 'closed' | 'open';
  /** While `open`: the next moment an attempt is allowed again. */
  readonly nextAttemptAtMs: number | null;
  /** How many consecutive failures opened the breaker. */
  readonly consecutiveFailures: number;
};

/**
 * A shape-only circuit breaker, and the reason it is this small.
 *
 * The product has no single Redis client object to put a wrapper in front of: ~30
 * callers inject `redisTokens.client` directly and each one already has its own
 * fail-open branch. Wrapping the client would have meant either a proxy (breaks
 * `duplicate()`, the WS adapter, BullMQ) or rewriting all of them.
 *
 * What was actually missing is the thing every one of those branches needs and none
 * of them has: a shared answer to "is Redis known to be down right now?". This
 * breaker holds exactly that. Callers ask before trying; a failure opens it for
 * `openMs`; after that one attempt is allowed (the "half-open" case) and success
 * closes it again. It fails **open**: an open breaker means "skip Redis, take the
 * fallback", never "deny the request".
 *
 * The state is in-process on purpose. A Redis-backed breaker would need Redis to
 * decide whether to use Redis, and an outage is exactly when that is not available —
 * each instance learning the shape of the outage on its own is cheap (one rejected
 * call per `openMs`) and it is the only version that works while Redis is down.
 */
export class RedisCircuitBreaker {
  private openedAtMs: number | null = null;
  private failures = 0;

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** True while Redis is known to be failing and the next attempt is not due yet. */
  isOpen(): boolean {
    if (this.openedAtMs === null) return false;
    return this.now() - this.openedAtMs < redisBreakerOpenMs;
  }

  /**
   * Reserve one attempt. While open and not yet due, returns false and the caller
   * must not touch Redis; when the window expired, the breaker moves to a
   * half-open attempt (still `open` until `recordSuccess`) so a burst of concurrent
   * requests cannot all hammer a Redis that is still down.
   */
  tryAcquire(): boolean {
    if (this.openedAtMs === null) return true;
    if (this.now() - this.openedAtMs < redisBreakerOpenMs) return false;
    // Half-open: exactly one caller gets the probe attempt.
    this.openedAtMs = this.now();
    return true;
  }

  recordSuccess(): void {
    this.openedAtMs = null;
    this.failures = 0;
  }

  recordFailure(): void {
    this.openedAtMs = this.now();
    this.failures += 1;
  }

  snapshot(): RedisBreakerState {
    const open = this.openedAtMs !== null && this.now() - this.openedAtMs < redisBreakerOpenMs;
    return {
      state: open ? 'open' : 'closed',
      nextAttemptAtMs: open && this.openedAtMs !== null ? this.openedAtMs + redisBreakerOpenMs : null,
      consecutiveFailures: this.failures,
    };
  }
}

/**
 * One breaker for the process. It is about the *dependency*, not about a cache key:
 * every Redis caller in an instance talks to the same server over the same network,
 * so one instance-wide answer is the truthful one.
 */
export const redisDependencyBreaker = new RedisCircuitBreaker();

/**
 * Runs one Redis call under the shared breaker.
 *
 * This is offered for new call sites and for the ones that want the protection
 * without writing it again; existing fail-open branches keep their own `try`/`catch`
 * (they already say what their fallback is) and get the bounded-wait half of the fix
 * from the shared client policy for free.
 */
export async function withRedisBreaker<T>(
  run: () => Promise<T>,
  options: {
    readonly breaker?: RedisCircuitBreaker;
    readonly onSkipped?: () => void;
    readonly onFailure?: (error: unknown) => void;
  } = {},
): Promise<T> {
  const breaker = options.breaker ?? redisDependencyBreaker;
  if (!breaker.tryAcquire()) {
    options.onSkipped?.();
    throw new RedisCircuitOpenError();
  }
  try {
    const result = await run();
    breaker.recordSuccess();
    return result;
  } catch (error) {
    breaker.recordFailure();
    options.onFailure?.(error);
    throw error;
  }
}

/** Thrown instead of touching Redis while the breaker is open. */
export class RedisCircuitOpenError extends Error {
  constructor() {
    super('redis_unavailable_circuit_open');
    this.name = 'RedisCircuitOpenError';
  }
}
