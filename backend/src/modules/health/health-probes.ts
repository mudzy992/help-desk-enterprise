import { performance } from 'node:perf_hooks';
import { workerHeartbeatIntervalMilliseconds } from '../integration-queue/worker-heartbeat.constants';
import { workerHeartbeatStaleSecondsDefault } from '../settings/worker-heartbeat-staleness';
import type {
  HealthProbeCacheEvent,
  HealthProbeCacheName,
  HealthProbeMetricErrorCategory,
  HealthProbeMetricName,
} from '../../common/observability/metric-cardinality.contract';
import { HealthProbeTelemetry } from './health-probe-telemetry';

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
export class HealthProbeTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`timeout after ${timeoutMs} ms`);
    this.name = 'HealthProbeTimeoutError';
  }
}

export type ProbeOperationObserver = {
  readonly started: () => void;
  readonly cancelRequested: (abandoned: boolean) => void;
  readonly settled: (wasAbandoned: boolean) => void;
};

function safelyObserve(callback: () => void): void {
  try {
    callback();
  } catch {
    // Local telemetry is best-effort and must never change probe behavior.
  }
}

export async function withTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  observer?: ProbeOperationObserver,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let operationSettled = false;
  let operationAbandoned = false;
  safelyObserve(() => observer?.started());
  const operation = Promise.resolve().then(() => work(controller.signal));
  if (observer !== undefined) {
    void operation.then(
      () => {
        operationSettled = true;
        safelyObserve(() => observer.settled(operationAbandoned));
      },
      () => {
        operationSettled = true;
        safelyObserve(() => observer.settled(operationAbandoned));
      },
    );
  }

  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new HealthProbeTimeoutError(timeoutMs);
        operationAbandoned = !operationSettled;
        safelyObserve(() => observer?.cancelRequested(operationAbandoned));
        // Settle the deadline race before abort listeners can reject their work;
        // a timeout-triggered AbortError must still be classified as a timeout.
        reject(error);
        controller.abort(error);
      }, timeoutMs);
    });
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const timeoutErrorCodes = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ETIME',
  'P2024',
  'P2028',
  '57014',
]);
const cancellationErrorCodes = new Set(['ABORT_ERR', 'ECANCELED']);

function readErrorCodes(error: unknown): readonly string[] {
  try {
    if (typeof error !== 'object' || error === null) return [];
    const codes: string[] = [];
    if ('code' in error && typeof error.code === 'string') codes.push(error.code);
    if (
      'meta' in error &&
      typeof error.meta === 'object' &&
      error.meta !== null &&
      'code' in error.meta &&
      typeof error.meta.code === 'string'
    ) {
      codes.push(error.meta.code);
    }
    return codes;
  } catch {
    return [];
  }
}

export function classifyHealthProbeError(error: unknown): HealthProbeMetricErrorCategory {
  try {
    if (error instanceof HealthProbeTimeoutError) return 'timeout';
    const name = error instanceof Error ? error.name : '';
    const codes = readErrorCodes(error);
    if (name === 'AbortError' || codes.some((code) => cancellationErrorCodes.has(code))) {
      return 'cancelled';
    }
    if (name === 'TimeoutError' || codes.some((code) => timeoutErrorCodes.has(code))) {
      return 'timeout';
    }
    return 'dependency_error';
  } catch {
    return 'dependency_error';
  }
}

async function probe(
  name: HealthProbeMetricName,
  work: (signal: AbortSignal) => Promise<unknown>,
  timeoutMs: number,
  telemetry?: HealthProbeTelemetry,
): Promise<ProbeState> {
  const startedAt = performance.now();
  const observer: ProbeOperationObserver | undefined = telemetry === undefined
    ? undefined
    : {
        started: () => telemetry.operationStarted(name),
        cancelRequested: (abandoned) => telemetry.operationCancelRequested(name, abandoned),
        settled: (wasAbandoned) => telemetry.operationSettled(name, wasAbandoned),
      };
  try {
    await withTimeout(work, timeoutMs, observer);
    telemetry?.recordProbe(name, 'success', 'none', performance.now() - startedAt);
    return 'ok';
  } catch (error) {
    telemetry?.recordProbe(
      name,
      'failure',
      classifyHealthProbeError(error),
      performance.now() - startedAt,
    );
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
  telemetry?: HealthProbeTelemetry,
): Promise<ReadinessResult> {
  const [database, redis] = await Promise.all([
    probe('database', dependencies.pingDatabase, readinessTimeouts.databaseMs, telemetry),
    probe('redis', dependencies.pingRedis, readinessTimeouts.redisMs, telemetry),
  ]);

  /*
    A dependency is not probed when the thing it depends on already failed: asking
    for a write while PostgreSQL refuses connections only spends the timeout budget
    of the monitor, and the answer is already known.
  */
  let schema: ProbeState;
  if (database !== 'ok') {
    schema = 'fail';
    telemetry?.recordProbe('schema', 'skipped', 'dependency_unavailable', 0);
  } else if (dependencies.checkSchema === undefined) {
    schema = 'ok';
  } else {
    schema = await probe('schema', dependencies.checkSchema, readinessTimeouts.databaseMs, telemetry);
  }

  let databaseWrite: ProbeState;
  if (database !== 'ok' || schema !== 'ok') {
    databaseWrite = 'fail';
    telemetry?.recordProbe('database_write', 'skipped', 'dependency_unavailable', 0);
  } else if (dependencies.writeDatabase === undefined) {
    databaseWrite = 'ok';
  } else {
    databaseWrite = await probe('database_write', dependencies.writeDatabase, readinessTimeouts.writeMs, telemetry);
  }

  let queue: ProbeState;
  if (redis !== 'ok') {
    queue = 'fail';
    telemetry?.recordProbe('queue', 'skipped', 'dependency_unavailable', 0);
  } else if (dependencies.writeQueue === undefined) {
    queue = 'ok';
  } else {
    queue = await probe('queue', dependencies.writeQueue, readinessTimeouts.writeMs, telemetry);
  }

  const auditAnchorReady = dependencies.auditAnchorReady?.();
  const auditAnchor = auditAnchorReady === false ? 'fail' : 'ok';
  if (dependencies.auditAnchorReady !== undefined) {
    telemetry?.recordProbe(
      'audit_anchor',
      auditAnchor === 'ok' ? 'success' : 'failure',
      auditAnchor === 'ok' ? 'none' : 'dependency_unavailable',
      0,
    );
  }

  const websocketAdapterReady = dependencies.websocketAdapterReady?.();
  const websocketAdapter = websocketAdapterReady === false ? 'fail' : 'ok';
  if (dependencies.websocketAdapterReady !== undefined) {
    telemetry?.recordProbe(
      'websocket_adapter',
      websocketAdapter === 'ok' ? 'success' : 'failure',
      websocketAdapter === 'ok' ? 'none' : 'dependency_unavailable',
      0,
    );
  }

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

/** Convert internal heartbeat detail to a finite telemetry category. */
export function workerHeartbeatTelemetryCategory(input: {
  readonly lastHeartbeatAt: string | null;
  readonly nowMs: number;
}, result: WorkerProbeResult): HealthProbeMetricErrorCategory {
  if (result.status === 'ok') return 'none';
  if (result.reason === 'redis_unavailable') return 'redis_unavailable';
  if (result.reason === 'missing') return 'missing';
  if (result.reason === 'stale') return 'stale';

  const heartbeatAt = input.lastHeartbeatAt === null
    ? Number.NaN
    : Date.parse(input.lastHeartbeatAt);
  return Number.isFinite(heartbeatAt) &&
    Number.isFinite(input.nowMs) &&
    heartbeatAt - input.nowMs > workerHeartbeatFutureSkewToleranceMs
    ? 'future'
    : 'malformed';
}

export type CachedProbeOptions<T> = {
  readonly telemetry?: HealthProbeTelemetry;
  readonly cacheName?: HealthProbeCacheName;
  readonly isSuccessful?: (value: T) => boolean;
};

function hasHealthyStatus(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'status' in value &&
    (value.status === 'ok' || value.status === 'degraded')
  );
}

/** Caches the probe promise for `ttlMs`; pending work stays single-flight after expiry. */
export class CachedProbe<T> {
  private value: {
    readonly at: number;
    readonly ttlMs: number;
    readonly result: Promise<T>;
    staleCandidate: boolean;
  } | null = null;
  private inFlight: Promise<T> | null = null;

  constructor(
    private readonly run: () => Promise<T>,
    private readonly ttlMs: number,
    /** Elapsed-time source; production defaults to a monotonic clock, never wall time. */
    private readonly now: () => number = () => performance.now(),
    /** Injected so replica-refresh jitter has a deterministic unit-test boundary. */
    private readonly random: () => number = Math.random,
    private readonly options: CachedProbeOptions<T> = {},
  ) {}

  get(): Promise<T> {
    const now = this.now();
    const inFlight = this.inFlight;
    if (inFlight !== null) {
      const current = this.value;
      if (current !== null && now - current.at >= current.ttlMs) {
        current.staleCandidate = true;
      }
      this.recordCacheEvent('in_flight');
      return inFlight;
    }

    const current = this.value;
    if (current !== null && now - current.at < current.ttlMs) {
      this.recordCacheEvent('hit');
      return current.result;
    }

    this.recordCacheEvent('miss');
    const sample = this.random();
    const boundedSample = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0;
    const effectiveTtlMs = Math.max(
      0,
      this.ttlMs * (1 - boundedSample * readinessCacheJitterFraction),
    );
    const at = this.now();
    const result = this.run();
    const entry = { at, ttlMs: effectiveTtlMs, result, staleCandidate: false };
    this.value = entry;
    this.inFlight = result;
    const clearInFlight = (value?: T) => {
      if (entry.staleCandidate && this.isSuccessful(value)) {
        this.recordCacheEvent('stale_success');
      }
      if (this.inFlight === result) this.inFlight = null;
    };
    void result.then((value) => clearInFlight(value), () => clearInFlight());
    return result;
  }

  private isSuccessful(value: T | undefined): boolean {
    if (value === undefined) return false;
    try {
      return this.options.isSuccessful?.(value) ?? hasHealthyStatus(value);
    } catch {
      return false;
    }
  }

  private recordCacheEvent(event: HealthProbeCacheEvent): void {
    try {
      this.options.telemetry?.recordCacheEvent(
        this.options.cacheName ?? 'readiness',
        event,
      );
    } catch {
      // Cache instrumentation is best-effort.
    }
  }
}
