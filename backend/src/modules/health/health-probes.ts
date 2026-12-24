import { performance } from 'node:perf_hooks';
import { workerHeartbeatIntervalMilliseconds } from '../integration-queue/worker-heartbeat.constants';
import { workerHeartbeatStaleSecondsDefault } from '../settings/worker-heartbeat-staleness';

/*
  W1.10 (`BA-xcut-12`): readiness that proves more than "a connection opened".

  What `/health/ready` proves:

    * `database` — `SELECT 1` proves connectivity; the separate `schema` check runs
      the migration sentinel (`schemaCompatibilityQuery`, from W1.2). W9.6 extracts
      that production check into `schema-compatibility-probe.ts` and registers a
      real-PostgreSQL integration suite for the applied, missing, pending and
      rolled-back migration states. The sentinel is also pinned to the latest
      registered migration by `db:migration-policy:check`.
    * `redis` — `PING`. A `PING` answers from a Redis that refuses writes: a
      read-only replica, a node above `maxmemory` with `noeviction`, a proxy whose
      ACL allows `+ping` and not `+set`. The API then "answers, caches miss", and
      every write path — rate limits, caches, locks, the BullMQ enqueue itself —
      fails behind a green readiness.
    * `queue` — nothing at all. Nothing proved that a job can be **added**.

  This module adds the two missing proofs, both of them **write-and-read-back**:

    * `databaseWrite` — inside a transaction that is rolled back, write a row into a
      real table, read it back, and compare. Rolled back on purpose: readiness must
      not leave evidence behind, and a `ROLLBACK` after a successful write still
      proves `INSERT` was permitted (the runtime role has DML, not DDL — W1.2 — so
      the probe also must never need DDL to prove it).
    * `queue` — `queue.add()` a probe job and confirm it reached the queue
      (`id` assigned), then remove it. A queue whose name changed, whose Redis
      connection lost write permission, or whose worker prefix is wrong fails here
      and nowhere else.

  Both are **degraded**, not fatal: an installation whose Redis is down is designed
  to keep answering (`ops/runbook/redis-down.md`), so a failed write proof must not
  pull a working API out of the load balancer. `status: 'degraded'` is served with
  200 and named in the body; a fatal dependency (`database`, `redis` read, schema,
  audit anchor, adapter) still returns 503. That distinction is the whole point:
  before this package the two failures were indistinguishable.

  Nothing from the errors leaks: the public shape carries `ok | fail` per check and
  a closed vocabulary for the reason code, never a host, a message or a value.
*/

export type ProbeState = 'ok' | 'fail';
export type ReadinessStatus = ProbeState | 'degraded';

/**
 * `fatal` checks pull the instance out of rotation (503).
 * `degraded` checks keep it answering but mark it in the body (200).
 */
export type ReadinessChecks = {
  readonly database: ProbeState;
  readonly redis: ProbeState;
  readonly auditAnchor: ProbeState;
  readonly websocketAdapter: ProbeState;
  readonly schema: ProbeState;
  readonly databaseWrite: ProbeState;
  readonly queue: ProbeState;
};

export type ReadinessResult = {
  readonly status: ReadinessStatus;
  readonly checks: ReadinessChecks;
  /** Closed vocabulary, one entry per failed degraded check; never an error message. */
  readonly degradedReasons: readonly string[];
};

export type ApiLifecycleState = 'starting' | 'ready' | 'draining';

/** The HTTP readiness contract adds process lifecycle to dependency readiness. */
export type CheckedApplicationReadinessResult = ReadinessResult & {
  readonly lifecycle: ApiLifecycleState;
  readonly checks: ReadinessChecks & { readonly lifecycle: ProbeState };
};

export type LifecycleBlockedReadinessResult = {
  readonly status: 'fail';
  readonly lifecycle: Exclude<ApiLifecycleState, 'ready'>;
  readonly degradedReasons: readonly [];
  readonly checks: {
    readonly database: 'not_checked';
    readonly redis: 'not_checked';
    readonly auditAnchor: 'not_checked';
    readonly websocketAdapter: 'not_checked';
    readonly schema: 'not_checked';
    readonly databaseWrite: 'not_checked';
    readonly queue: 'not_checked';
    readonly lifecycle: 'fail';
  };
};

export type ApplicationReadinessResult =
  | CheckedApplicationReadinessResult
  | LifecycleBlockedReadinessResult;

/**
 * Apply the live lifecycle after cached dependency probes. A starting or draining
 * state is handled by `lifecycleBlockedReadiness` before dependency work begins.
 */
export function withApplicationLifecycle(
  readiness: ReadinessResult,
  lifecycle: ApiLifecycleState,
): CheckedApplicationReadinessResult {
  const lifecycleCheck: ProbeState = lifecycle === 'ready' ? 'ok' : 'fail';
  return {
    ...readiness,
    status: lifecycleCheck === 'ok' ? readiness.status : 'fail',
    degradedReasons: lifecycleCheck === 'ok' ? readiness.degradedReasons : [],
    lifecycle,
    checks: {
      ...readiness.checks,
      lifecycle: lifecycleCheck,
    },
  };
}

/** Skip potentially slow dependency probes while startup/drain already blocks rotation. */
export function lifecycleBlockedReadiness(
  lifecycle: Exclude<ApiLifecycleState, 'ready'>,
): LifecycleBlockedReadinessResult {
  return {
    status: 'fail',
    lifecycle,
    degradedReasons: [],
    checks: {
      database: 'not_checked',
      redis: 'not_checked',
      auditAnchor: 'not_checked',
      websocketAdapter: 'not_checked',
      schema: 'not_checked',
      databaseWrite: 'not_checked',
      queue: 'not_checked',
      lifecycle: 'fail',
    },
  };
}

export const readinessDegradedReason = Object.freeze({
  databaseWrite: 'database_write',
  queue: 'queue_write',
} as const);

export type WorkerHeartbeatEvaluation =
  | {
      readonly status: 'ok';
      readonly reason: 'fresh';
      /** Internal signal used by CLI/ops-health; never include in the anonymous HTTP response. */
      readonly heartbeatAgeSeconds: number;
    }
  | {
      readonly status: 'fail';
      readonly reason: 'stale';
      /** Internal diagnostic retained for CLI/ops-health; never public. */
      readonly heartbeatAgeSeconds: number;
    }
  | {
      readonly status: 'fail';
      readonly reason: 'missing' | 'invalid';
      readonly heartbeatAgeSeconds: null;
    };

/** Result of the cached HTTP probe, including dependency availability. */
export type WorkerProbeResult =
  | WorkerHeartbeatEvaluation
  | {
      readonly status: 'fail';
      readonly reason: 'redis_unavailable';
      readonly heartbeatAgeSeconds: null;
    };

/** Minimal anonymous `/health/worker` payload: no timestamps, ages, or raw errors. */
export type WorkerHealthResponse =
  | { readonly status: 'ok' }
  | {
      readonly status: 'fail';
      readonly reason:
        | 'heartbeat_missing'
        | 'heartbeat_invalid'
        | 'heartbeat_stale'
        | 'redis_unavailable';
    };

/** Convert internal probe detail into a closed-vocabulary public response. */
export function toWorkerHealthResponse(result: WorkerProbeResult): WorkerHealthResponse {
  if (result.status === 'ok') return { status: 'ok' };

  switch (result.reason) {
    case 'missing':
      return { status: 'fail', reason: 'heartbeat_missing' };
    case 'invalid':
      return { status: 'fail', reason: 'heartbeat_invalid' };
    case 'stale':
      return { status: 'fail', reason: 'heartbeat_stale' };
    case 'redis_unavailable':
      return { status: 'fail', reason: 'redis_unavailable' };
  }
}

export const readinessTimeouts = { databaseMs: 2_000, redisMs: 1_000, writeMs: 2_000 } as const;
export const readinessCacheMs = 5_000;
/** Downward-only cache jitter is bounded to 10% of the configured TTL. */
export const readinessCacheJitterFraction = 0.1;
/** Default from `private.ops.thresholds.workerHeartbeatStaleSeconds`. */
export const defaultWorkerHeartbeatStaleSeconds =
  workerHeartbeatStaleSecondsDefault;
/** Half of the 10-second writer cadence: bounded skew must stay below one full write period. */
export const workerHeartbeatFutureSkewToleranceMs =
  workerHeartbeatIntervalMilliseconds / 2;
/** Ops watchdog / health card: absorb brief Redis misses (eviction blip, reconnect). */
export const workerHeartbeatReadAttempts = 3;
export const workerHeartbeatReadDelayMs = 150;

/** The tables the write probe uses: small, indexed by primary key, never a hot path. */
export const readinessWriteProbeTable = 'AppSetting' as const;
export const readinessWriteProbeKeyPrefix = '__health_write_probe__';

export async function readWorkerHeartbeatValue(
  read: () => Promise<string | null>,
  options: { readonly attempts?: number; readonly delayMs?: number } = {},
): Promise<string | null> {
  const attempts = options.attempts ?? workerHeartbeatReadAttempts;
  const delayMs = options.delayMs ?? workerHeartbeatReadDelayMs;
  for (let index = 0; index < attempts; index += 1) {
    const value = await read();
    if (value !== null) return value;
    if (index < attempts - 1) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return null;
}

/**
 * Races an operation against a deadline and aborts its work when the deadline wins.
 *
 * Aborting is cooperative: callers that use a driver without AbortSignal support
 * must also apply that driver's own cancellation/deadline (for example PostgreSQL
 * `statement_timeout`). A Promise.race by itself only stops waiting and is not a
 * resource bound.
 */
export async function withTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`timeout after ${timeoutMs} ms`);
        reject(error);
        controller.abort(error);
      }, timeoutMs);
    });
    return await Promise.race([
      Promise.resolve().then(() => work(controller.signal)),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function probe(
  work: (signal: AbortSignal) => Promise<unknown>,
  timeoutMs: number,
): Promise<ProbeState> {
  try {
    await withTimeout(work, timeoutMs);
    return 'ok';
  } catch {
    return 'fail';
  }
}

/**
 * The one rule that decides the HTTP status, kept pure so it is testable:
 *
 *   any fatal check failed          -> 'fail'      (503, out of rotation)
 *   a degraded check failed         -> 'degraded'  (200, in rotation, named)
 *   everything passed               -> 'ok'        (200)
 */
export function resolveReadinessStatus(
  checks: ReadinessChecks,
): { readonly status: ReadinessStatus; readonly degradedReasons: readonly string[] } {
  const fatal: ReadonlyArray<readonly [keyof ReadinessChecks, ProbeState]> = [
    ['database', checks.database],
    ['redis', checks.redis],
    ['schema', checks.schema],
    ['auditAnchor', checks.auditAnchor],
    ['websocketAdapter', checks.websocketAdapter],
  ];
  if (fatal.some(([, state]) => state === 'fail')) return { status: 'fail', degradedReasons: [] };
  const degradedReasons: string[] = [];
  if (checks.databaseWrite === 'fail') degradedReasons.push(readinessDegradedReason.databaseWrite);
  if (checks.queue === 'fail') degradedReasons.push(readinessDegradedReason.queue);
  return degradedReasons.length > 0
    ? { status: 'degraded', degradedReasons }
    : { status: 'ok', degradedReasons: [] };
}

/**
 * `schema` is reported as its own check instead of hiding inside `database`:
 * "PostgreSQL is up and the schema is wrong" is the one failure a rolling deploy
 * produces on its own, and it must be readable from the response, not inferred
 * from a log line.
 */
export function composeReadiness(input: {
  readonly database: ProbeState;
  readonly schema: ProbeState;
  readonly redis: ProbeState;
  readonly auditAnchor: ProbeState;
  readonly websocketAdapter: ProbeState;
  readonly databaseWrite: ProbeState;
  readonly queue: ProbeState;
}): ReadinessResult {
  const checks: ReadinessChecks = {
    database: input.database,
    redis: input.redis,
    auditAnchor: input.auditAnchor,
    websocketAdapter: input.websocketAdapter,
    schema: input.schema,
    databaseWrite: input.databaseWrite,
    queue: input.queue,
  };
  const { status, degradedReasons } = resolveReadinessStatus(checks);
  return { status, checks, degradedReasons };
}

export function withWebsocketAdapterHealth(cached: ReadinessResult, ready: boolean): ReadinessResult {
  return composeReadiness({
    database: cached.checks.database,
    schema: cached.checks.schema,
    redis: cached.checks.redis,
    auditAnchor: cached.checks.auditAnchor,
    websocketAdapter: ready ? 'ok' : 'fail',
    databaseWrite: cached.checks.databaseWrite,
    queue: cached.checks.queue,
  });
}

/** The abort-aware dependency work the controller injects into a timed probe. */
export type ReadinessWork = (signal: AbortSignal) => Promise<unknown>;

/** The dependencies the controller injects; all of them are optional in tests. */
export type ReadinessDependencies = {
  readonly pingDatabase: ReadinessWork;
  readonly pingRedis: ReadinessWork;
  /** `SELECT 1` success is not schema compatibility; this is the sentinel query. */
  readonly checkSchema?: ReadinessWork;
  readonly auditAnchorReady?: () => boolean;
  readonly websocketAdapterReady?: () => boolean;
  /** Write-and-read-back inside a rolled-back transaction. */
  readonly writeDatabase?: ReadinessWork;
  /** `add` a probe job and confirm it landed, then remove it. */
  readonly writeQueue?: ReadinessWork;
};

export async function probeReadiness(
  dependencies: ReadinessDependencies,
): Promise<ReadinessResult> {
  const [database, redis] = await Promise.all([
    probe(dependencies.pingDatabase, readinessTimeouts.databaseMs),
    probe(dependencies.pingRedis, readinessTimeouts.redisMs),
  ]);

  /*
    A dependency is not probed when the thing it depends on already failed: asking
    for a write while PostgreSQL refuses connections only spends the timeout budget
    of the monitor, and the answer is already known.
  */
  const schema =
    database !== 'ok'
      ? 'fail'
      : dependencies.checkSchema === undefined
        ? 'ok'
        : await probe(dependencies.checkSchema, readinessTimeouts.databaseMs);

  const databaseWrite =
    database !== 'ok' || schema !== 'ok'
      ? 'fail'
      : dependencies.writeDatabase === undefined
        ? 'ok'
        : await probe(dependencies.writeDatabase, readinessTimeouts.writeMs);

  const queue =
    redis !== 'ok'
      ? 'fail'
      : dependencies.writeQueue === undefined
        ? 'ok'
        : await probe(dependencies.writeQueue, readinessTimeouts.writeMs);

  const auditAnchor = dependencies.auditAnchorReady?.() === false ? 'fail' : 'ok';
  const websocketAdapter =
    dependencies.websocketAdapterReady?.() === false ? 'fail' : 'ok';

  return composeReadiness({
    database,
    schema,
    redis,
    auditAnchor,
    websocketAdapter,
    databaseWrite,
    queue,
  });
}

export function evaluateWorkerHeartbeat(input: {
  readonly lastHeartbeatAt: string | null;
  readonly nowMs: number;
  readonly staleSeconds: number;
}): WorkerHeartbeatEvaluation {
  if (input.lastHeartbeatAt === null) {
    return { status: 'fail', heartbeatAgeSeconds: null, reason: 'missing' };
  }

  const at = Date.parse(input.lastHeartbeatAt);
  if (
    !Number.isFinite(at) ||
    !Number.isFinite(input.nowMs) ||
    !Number.isSafeInteger(input.staleSeconds) ||
    input.staleSeconds < 1
  ) {
    return { status: 'fail', heartbeatAgeSeconds: null, reason: 'invalid' };
  }

  const ageMs = input.nowMs - at;
  if (!Number.isFinite(ageMs) || ageMs < -workerHeartbeatFutureSkewToleranceMs) {
    return { status: 'fail', heartbeatAgeSeconds: null, reason: 'invalid' };
  }

  const age = Math.max(0, Math.round(ageMs / 1000));
  if (ageMs > input.staleSeconds * 1000) {
    return { status: 'fail', heartbeatAgeSeconds: age, reason: 'stale' };
  }
  return { status: 'ok', heartbeatAgeSeconds: age, reason: 'fresh' };
}

/** Caches the probe promise for `ttlMs`; pending work stays single-flight after expiry. */
export class CachedProbe<T> {
  private value: { readonly at: number; readonly ttlMs: number; readonly result: Promise<T> } | null = null;
  private inFlight: Promise<T> | null = null;

  constructor(
    private readonly run: () => Promise<T>,
    private readonly ttlMs: number,
    /** Elapsed-time source; production defaults to a monotonic clock, never wall time. */
    private readonly now: () => number = () => performance.now(),
    /** Injected so replica-refresh jitter has a deterministic unit-test boundary. */
    private readonly random: () => number = Math.random,
  ) {}

  get(): Promise<T> {
    const inFlight = this.inFlight;
    if (inFlight !== null) return inFlight;

    const current = this.value;
    if (current !== null && this.now() - current.at < current.ttlMs) return current.result;

    const sample = this.random();
    const boundedSample = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0;
    const effectiveTtlMs = Math.max(
      0,
      this.ttlMs * (1 - boundedSample * readinessCacheJitterFraction),
    );
    const at = this.now();
    const result = this.run();
    this.value = { at, ttlMs: effectiveTtlMs, result };
    this.inFlight = result;
    const clearInFlight = () => {
      if (this.inFlight === result) this.inFlight = null;
    };
    void result.then(clearInFlight, clearInFlight);
    return result;
  }
}
