import { performance } from 'node:perf_hooks';
import { workerHeartbeatIntervalMilliseconds } from '../integration-queue/worker-heartbeat.constants';
import {
  CachedProbe,
  classifyHealthProbeError,
  composeReadiness,
  evaluateWorkerHeartbeat,
  lifecycleBlockedReadiness,
  probeReadiness,
  readWorkerHeartbeatValue,
  readinessTimeouts,
  readinessCacheJitterFraction,
  readinessDegradedReason,
  resolveReadinessStatus,
  workerHeartbeatFutureSkewToleranceMs,
  withApplicationLifecycle,
  withTimeout,
  withWebsocketAdapterHealth,
  workerHeartbeatTelemetryCategory,
  type ReadinessChecks,
} from './health-probes';
import { HealthProbeTelemetry } from './health-probe-telemetry';

const healthyChecks: ReadinessChecks = {
  database: 'ok',
  redis: 'ok',
  auditAnchor: 'ok',
  websocketAdapter: 'ok',
  schema: 'ok',
  databaseWrite: 'ok',
  queue: 'ok',
};

describe('health probes (2.7 §3, W1.10/BA-xcut-12)', () => {
  it('readiness is ok only when database and Redis both answer', async () => {
    const ok = () => Promise.resolve(1);
    const down = () => Promise.reject(new Error('ECONNREFUSED 10.0.0.1:5432'));
    await expect(probeReadiness({ pingDatabase: ok, pingRedis: ok })).resolves.toEqual({
      status: 'ok',
      checks: healthyChecks,
      degradedReasons: [],
    });
    const failed = await probeReadiness({
      pingDatabase: ok,
      pingRedis: ok,
      websocketAdapterReady: () => false,
    });
    expect(failed).toEqual({
      status: 'fail',
      checks: { ...healthyChecks, websocketAdapter: 'fail' },
      degradedReasons: [],
    });
    // Nothing from dependency errors or adapter reasons leaks into the public result.
    const databaseFailure = await probeReadiness({ pingDatabase: down, pingRedis: ok });
    expect(databaseFailure).toMatchObject({
      status: 'fail',
      checks: { database: 'fail', websocketAdapter: 'ok' },
    });
    expect(JSON.stringify(databaseFailure)).not.toContain('10.0.0.1');
  });

  /*
    The finding itself: `PING` and `SELECT 1` are satisfied by a connection that
    cannot write. These three tests are the contract that was missing.
  */
  it('a read-only database fails the write check, not the read check', async () => {
    const ok = () => Promise.resolve(1);
    const result = await probeReadiness({
      pingDatabase: ok,
      pingRedis: ok,
      writeDatabase: () => Promise.reject(new Error('ERROR: cannot execute INSERT in a read-only transaction')),
    });
    expect(result.checks).toMatchObject({ database: 'ok', schema: 'ok', databaseWrite: 'fail' });
    // Degraded, not fatal: the instance still serves reads and is still in rotation.
    expect(result.status).toBe('degraded');
    expect(result.degradedReasons).toEqual([readinessDegradedReason.databaseWrite]);
    expect(JSON.stringify(result)).not.toContain('read-only transaction');
  });

  it('a Redis that refuses writes fails the queue check, not the PING', async () => {
    const ok = () => Promise.resolve('PONG');
    const result = await probeReadiness({
      pingDatabase: ok,
      pingRedis: ok,
      writeQueue: () => Promise.reject(new Error('NOPERM this user has no permissions to run the \'set\' command')),
    });
    expect(result.checks).toMatchObject({ redis: 'ok', queue: 'fail' });
    expect(result.status).toBe('degraded');
    expect(result.degradedReasons).toEqual([readinessDegradedReason.queue]);
    expect(JSON.stringify(result)).not.toContain('NOPERM');
  });

  it('schema compatibility is its own check and a mismatch fails readiness', async () => {
    const ok = () => Promise.resolve(1);
    const result = await probeReadiness({
      pingDatabase: ok,
      pingRedis: ok,
      checkSchema: () => Promise.reject(new Error('database schema is not compatible')),
    });
    expect(result.checks).toMatchObject({ database: 'ok', schema: 'fail' });
    expect(result.status).toBe('fail');
    // A failed schema makes the write probe meaningless; it must not be attempted.
    expect(result.checks.databaseWrite).toBe('fail');
  });

  it('does not probe a dependency whose prerequisite already failed', async () => {
    const writeDatabase = jest.fn();
    const writeQueue = jest.fn();
    const checkSchema = jest.fn();
    const result = await probeReadiness({
      pingDatabase: () => Promise.reject(new Error('down')),
      pingRedis: () => Promise.reject(new Error('down')),
      checkSchema,
      writeDatabase,
      writeQueue,
    });
    expect(result.status).toBe('fail');
    expect(checkSchema).not.toHaveBeenCalled();
    expect(writeDatabase).not.toHaveBeenCalled();
    expect(writeQueue).not.toHaveBeenCalled();
  });

  it('resolveReadinessStatus keeps the two classes apart', () => {
    expect(resolveReadinessStatus(healthyChecks)).toEqual({ status: 'ok', degradedReasons: [] });
    expect(resolveReadinessStatus({ ...healthyChecks, databaseWrite: 'fail' })).toEqual({
      status: 'degraded',
      degradedReasons: [readinessDegradedReason.databaseWrite],
    });
    expect(resolveReadinessStatus({ ...healthyChecks, databaseWrite: 'fail', queue: 'fail' })).toEqual({
      status: 'degraded',
      degradedReasons: [readinessDegradedReason.databaseWrite, readinessDegradedReason.queue],
    });
    // A fatal failure wins over any degraded one, and drops the degraded reasons:
    // once the instance is out of rotation, its write paths are not the story.
    expect(resolveReadinessStatus({ ...healthyChecks, queue: 'fail', schema: 'fail' })).toEqual({
      status: 'fail',
      degradedReasons: [],
    });
  });

  it('overlays startup and draining lifecycle failures without changing dependency checks', () => {
    expect(lifecycleBlockedReadiness('starting')).toMatchObject({
      status: 'fail',
      lifecycle: 'starting',
      checks: {
        database: 'not_checked',
        redis: 'not_checked',
        lifecycle: 'fail',
      },
    });
    expect(lifecycleBlockedReadiness('draining')).toMatchObject({
      status: 'fail',
      lifecycle: 'draining',
      checks: {
        database: 'not_checked',
        redis: 'not_checked',
        lifecycle: 'fail',
      },
    });

    const healthy = composeReadiness(healthyChecks);
    expect(withApplicationLifecycle(healthy, 'starting')).toMatchObject({
      status: 'fail',
      lifecycle: 'starting',
      checks: { database: 'ok', lifecycle: 'fail' },
    });
    expect(withApplicationLifecycle(healthy, 'draining')).toMatchObject({
      status: 'fail',
      lifecycle: 'draining',
      checks: { database: 'ok', lifecycle: 'fail' },
    });
    expect(withApplicationLifecycle(healthy, 'ready')).toMatchObject({
      status: 'ok',
      lifecycle: 'ready',
      checks: { database: 'ok', lifecycle: 'ok' },
    });

    const degraded = composeReadiness({ ...healthyChecks, databaseWrite: 'fail' });
    expect(withApplicationLifecycle(degraded, 'ready')).toMatchObject({
      status: 'degraded',
      lifecycle: 'ready',
      checks: { databaseWrite: 'fail', lifecycle: 'ok' },
    });
    expect(withApplicationLifecycle(degraded, 'draining')).toMatchObject({
      status: 'fail',
      degradedReasons: [],
    });
  });

  it('overlays current adapter health instead of serving a stale cached state', () => {
    const cachedHealthy = composeReadiness(healthyChecks);
    const cachedWithAdapterFailure = {
      ...cachedHealthy,
      status: 'fail' as const,
      checks: { ...cachedHealthy.checks, websocketAdapter: 'fail' as const },
    };
    expect(withWebsocketAdapterHealth(cachedHealthy, false)).toMatchObject({
      status: 'fail',
      checks: { websocketAdapter: 'fail' },
    });
    expect(withWebsocketAdapterHealth(cachedWithAdapterFailure, true)).toMatchObject({
      status: 'ok',
      checks: { websocketAdapter: 'ok' },
    });
  });

  it('a hanging dependency is cancelled at its timeout instead of outliving the probe', async () => {
    jest.useFakeTimers();
    let cancelled = 0;
    let signal: AbortSignal | undefined;
    try {
      const pending = probeReadiness({
        pingDatabase: (currentSignal?: AbortSignal) => new Promise((resolve) => {
          signal = currentSignal;
          currentSignal?.addEventListener('abort', () => {
            cancelled += 1;
            resolve(undefined);
          }, { once: true });
        }),
        pingRedis: () => Promise.resolve('PONG'),
      });
      const outcome = expect(pending).resolves.toMatchObject({
        status: 'fail',
        checks: { database: 'fail', redis: 'ok' },
      });
      await jest.advanceTimersByTimeAsync(readinessTimeouts.databaseMs);
      await outcome;
      expect(signal?.aborted).toBe(true);
      expect(cancelled).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('withTimeout aborts the underlying work when its deadline expires', async () => {
    jest.useFakeTimers();
    let active = 0;
    let cancelled = 0;
    try {
      const pending = withTimeout((signal?: AbortSignal) => new Promise<void>((resolve) => {
        active += 1;
        signal?.addEventListener('abort', () => {
          active -= 1;
          cancelled += 1;
          resolve();
        }, { once: true });
      }), 25);
      const rejection = expect(pending).rejects.toThrow('timeout after 25 ms');
      await jest.advanceTimersByTimeAsync(25);
      await rejection;
      expect(cancelled).toBe(1);
      expect(active).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps timeout classification when an abort-aware operation rejects on cancellation', async () => {
    jest.useFakeTimers();
    const logger = { log: jest.fn(), warn: jest.fn(), debug: jest.fn() };
    const telemetry = new HealthProbeTelemetry({ logger, monotonicNow: () => 0 });

    try {
      const pending = probeReadiness({
        pingDatabase: (signal) => new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('cancelled by timeout'), { name: 'AbortError' }));
          }, { once: true });
        }),
        pingRedis: () => Promise.resolve('PONG'),
      }, telemetry);
      const outcome = expect(pending).resolves.toMatchObject({ checks: { database: 'fail' } });
      await jest.advanceTimersByTimeAsync(readinessTimeouts.databaseMs);
      await outcome;

      expect(telemetry.snapshot().probeResults).toContainEqual({
        probe: 'database',
        outcome: 'failure',
        errorCategory: 'timeout',
        count: 1,
      });
      expect(telemetry.snapshot()).toMatchObject({
        inFlight: { database: 0 },
        abandoned: { database: 0 },
        cancellationRequests: { database: 1 },
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('withTimeout returns the value when it arrives in time', async () => {
    await expect(withTimeout(() => Promise.resolve(7), 50)).resolves.toBe(7);
  });

  it('readWorkerHeartbeatValue retries until a value appears', async () => {
    let calls = 0;
    const value = await readWorkerHeartbeatValue(async () => {
      calls += 1;
      return calls < 2 ? null : '2026-09-28T12:00:00.000Z';
    }, { attempts: 3, delayMs: 0 });
    expect(value).toBe('2026-09-28T12:00:00.000Z');
    expect(calls).toBe(2);
  });

  it('worker heartbeat classifies fresh, stale, missing, and malformed timestamps', () => {
    const now = Date.parse('2026-09-28T12:00:00Z');
    expect(evaluateWorkerHeartbeat({ lastHeartbeatAt: '2026-09-28T11:59:50Z', nowMs: now, staleSeconds: 120 })).toEqual({
      status: 'ok',
      heartbeatAgeSeconds: 10,
      reason: 'fresh',
    });
    expect(evaluateWorkerHeartbeat({ lastHeartbeatAt: '2026-09-28T11:57:00Z', nowMs: now, staleSeconds: 120 })).toEqual({
      status: 'fail',
      heartbeatAgeSeconds: 180,
      reason: 'stale',
    });
    expect(evaluateWorkerHeartbeat({ lastHeartbeatAt: null, nowMs: now, staleSeconds: 120 })).toEqual({
      status: 'fail',
      heartbeatAgeSeconds: null,
      reason: 'missing',
    });
    expect(evaluateWorkerHeartbeat({ lastHeartbeatAt: 'garbage', nowMs: now, staleSeconds: 120 })).toEqual({
      status: 'fail',
      heartbeatAgeSeconds: null,
      reason: 'invalid',
    });
  });

  it('derives the future-skew policy from half the heartbeat writer cadence', () => {
    expect(workerHeartbeatFutureSkewToleranceMs).toBe(
      workerHeartbeatIntervalMilliseconds / 2,
    );
  });

  it('rejects a worker heartbeat beyond the bounded future clock-skew allowance', () => {
    const now = Date.parse('2026-09-28T12:00:00Z');
    const staleSeconds = 120;
    const toleratedFuture = new Date(now + workerHeartbeatFutureSkewToleranceMs).toISOString();
    const excessiveFuture = new Date(now + workerHeartbeatFutureSkewToleranceMs + 1).toISOString();

    expect(evaluateWorkerHeartbeat({ lastHeartbeatAt: toleratedFuture, nowMs: now, staleSeconds })).toEqual({
      status: 'ok',
      heartbeatAgeSeconds: 0,
      reason: 'fresh',
    });
    expect(evaluateWorkerHeartbeat({ lastHeartbeatAt: excessiveFuture, nowMs: now, staleSeconds })).toEqual({
      status: 'fail',
      heartbeatAgeSeconds: null,
      reason: 'invalid',
    });
  });

  it('fails closed if the evaluator clock is not finite', () => {
    expect(evaluateWorkerHeartbeat({
      lastHeartbeatAt: '2026-09-28T12:00:00.000Z',
      nowMs: Number.NaN,
      staleSeconds: 120,
    })).toEqual({ status: 'fail', heartbeatAgeSeconds: null, reason: 'invalid' });
  });

  it('repeated timed-out work leaves no active operation after each abort', async () => {
    jest.useFakeTimers();
    let active = 0;
    let maximumActive = 0;
    let cancelled = 0;
    const runHangingProbe = () =>
      withTimeout((signal?: AbortSignal) => new Promise<void>((resolve) => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        signal?.addEventListener('abort', () => {
          active -= 1;
          cancelled += 1;
          resolve();
        }, { once: true });
      }), 1_000);

    try {
      const first = runHangingProbe();
      const firstRejection = expect(first).rejects.toThrow('timeout after 1000 ms');
      await jest.advanceTimersByTimeAsync(1_000);
      await firstRejection;
      expect(active).toBe(0);

      const second = runHangingProbe();
      const secondRejection = expect(second).rejects.toThrow('timeout after 1000 ms');
      await jest.advanceTimersByTimeAsync(1_000);
      await secondRejection;

      expect(cancelled).toBe(2);
      expect(active).toBe(0);
      expect(maximumActive).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('CachedProbe runs once per TTL window', async () => {
    let clock = 0;
    const run = jest.fn(async () => clock);
    const cached = new CachedProbe(run, 5_000, () => clock, () => 0);
    await cached.get();
    clock = 4_999;
    await cached.get();
    expect(run).toHaveBeenCalledTimes(1);
    clock = 5_000;
    await expect(cached.get()).resolves.toBe(5_000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('CachedProbe TTL is unaffected by wall-clock rollback', async () => {
    let wallClockMs = 100_000;
    let monotonicMs = 0;
    const wallClockSpy = jest.spyOn(Date, 'now').mockImplementation(() => wallClockMs);
    const monotonicClockSpy = jest.spyOn(performance, 'now').mockImplementation(() => monotonicMs);
    const run = jest.fn()
      .mockResolvedValueOnce('first')
      .mockResolvedValueOnce('second');
    const cached = new CachedProbe(run, 5_000, undefined, () => 0);

    try {
      await expect(cached.get()).resolves.toBe('first');
      wallClockMs -= 60_000;
      monotonicMs = 4_999;
      await expect(cached.get()).resolves.toBe('first');
      monotonicMs = 5_000;
      await expect(cached.get()).resolves.toBe('second');
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      wallClockSpy.mockRestore();
      monotonicClockSpy.mockRestore();
    }
  });

  it('bounds downward TTL jitter and disperses replica refreshes', async () => {
    let monotonicMs = 0;
    const samples = [0, 0.5, 1];
    const runs = samples.map(() => jest.fn(async () => 0));
    const replicas = samples.map((sample, index) =>
      new CachedProbe(runs[index], 5_000, () => monotonicMs, () => sample),
    );
    expect(readinessCacheJitterFraction).toBe(0.1);

    const readAll = () => Promise.all(replicas.map((replica) => replica.get()));
    await readAll();
    expect(runs.map((run) => run.mock.calls.length)).toEqual([1, 1, 1]);

    monotonicMs = 4_499;
    await readAll();
    expect(runs.map((run) => run.mock.calls.length)).toEqual([1, 1, 1]);

    monotonicMs = 4_500;
    await readAll();
    expect(runs.map((run) => run.mock.calls.length)).toEqual([1, 1, 2]);

    monotonicMs = 4_749;
    await readAll();
    expect(runs.map((run) => run.mock.calls.length)).toEqual([1, 1, 2]);

    monotonicMs = 4_750;
    await readAll();
    expect(runs.map((run) => run.mock.calls.length)).toEqual([1, 2, 2]);

    monotonicMs = 4_999;
    await readAll();
    expect(runs.map((run) => run.mock.calls.length)).toEqual([1, 2, 2]);

    monotonicMs = 5_000;
    await readAll();
    expect(runs.map((run) => run.mock.calls.length)).toEqual([2, 2, 2]);
  });

  it('keeps a pending probe single-flight after TTL expiry and retries when it settles', async () => {
    let clock = 0;
    let active = 0;
    let maximumActive = 0;
    let resolveFirst!: (value: number) => void;
    let resolveSecond!: (value: number) => void;
    const firstWork = new Promise<number>((resolve) => {
      resolveFirst = resolve;
    });
    const secondWork = new Promise<number>((resolve) => {
      resolveSecond = resolve;
    });
    const track = (work: Promise<number>) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      return work.finally(() => {
        active -= 1;
      });
    };
    let starts = 0;
    const run = () => {
      starts += 1;
      return track(starts === 1 ? firstWork : secondWork);
    };
    const cached = new CachedProbe(run, 5_000, () => clock, () => 0);

    const firstRequest = cached.get();
    clock = 5_000;
    const requestAtExpiredTtl = cached.get();
    const anotherRequestAtExpiredTtl = cached.get();
    const sharedInFlight =
      requestAtExpiredTtl === firstRequest && anotherRequestAtExpiredTtl === firstRequest;
    const startsBeforeSettle = starts;

    resolveFirst(1);
    if (!sharedInFlight) resolveSecond(99);
    await Promise.all([firstRequest, requestAtExpiredTtl, anotherRequestAtExpiredTtl]);

    expect(sharedInFlight).toBe(true);
    expect(startsBeforeSettle).toBe(1);
    expect(active).toBe(0);

    const retry = cached.get();
    expect(starts).toBe(2);
    expect(active).toBe(1);
    resolveSecond(2);
    await expect(retry).resolves.toBe(2);
    expect(active).toBe(0);
    expect(maximumActive).toBe(1);
  });

  it('releases an expired in-flight probe after cancellation so the next caller can retry', async () => {
    let clock = 0;
    let active = 0;
    let maximumActive = 0;
    let rejectFirst!: (reason?: unknown) => void;
    let resolveSecond!: (value: number) => void;
    const firstWork = new Promise<number>((_resolve, reject) => {
      rejectFirst = reject;
    });
    const secondWork = new Promise<number>((resolve) => {
      resolveSecond = resolve;
    });
    const track = (work: Promise<number>) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      return work.finally(() => {
        active -= 1;
      });
    };
    let starts = 0;
    const run = () => {
      starts += 1;
      return track(starts === 1 ? firstWork : secondWork);
    };
    const cached = new CachedProbe(run, 5_000, () => clock, () => 0);

    const firstRequest = cached.get();
    const cancellation = expect(firstRequest).rejects.toThrow('probe cancelled');
    clock = 5_000;
    const requestAtExpiredTtl = cached.get();
    const anotherRequestAtExpiredTtl = cached.get();
    const sharedInFlight =
      requestAtExpiredTtl === firstRequest && anotherRequestAtExpiredTtl === firstRequest;
    const startsBeforeCancellation = starts;

    if (!sharedInFlight) resolveSecond(99);
    rejectFirst(new Error('probe cancelled'));
    await Promise.allSettled([firstRequest, requestAtExpiredTtl, anotherRequestAtExpiredTtl]);
    await cancellation;

    expect(sharedInFlight).toBe(true);
    expect(startsBeforeCancellation).toBe(1);
    expect(active).toBe(0);

    const retry = cached.get();
    expect(starts).toBe(2);
    expect(active).toBe(1);
    resolveSecond(2);
    await expect(retry).resolves.toBe(2);
    expect(active).toBe(0);
    expect(maximumActive).toBe(1);
  });

  it('records probe categories and skipped dependent work without logging raw errors', async () => {
    const logger = { log: jest.fn(), warn: jest.fn(), debug: jest.fn() };
    const telemetry = new HealthProbeTelemetry({ logger, monotonicNow: () => 0 });
    const rawDatabaseError = new Error('postgres://operator:secret@db.internal:5432/helpdesk');

    await probeReadiness({
      pingDatabase: () => Promise.reject(rawDatabaseError),
      pingRedis: () => Promise.resolve('PONG'),
      checkSchema: jest.fn(),
      writeDatabase: jest.fn(),
      writeQueue: jest.fn(),
    }, telemetry);

    expect(telemetry.snapshot().probeResults).toEqual(expect.arrayContaining([
      { probe: 'database', outcome: 'failure', errorCategory: 'dependency_error', count: 1 },
      { probe: 'redis', outcome: 'success', errorCategory: 'none', count: 1 },
      { probe: 'schema', outcome: 'skipped', errorCategory: 'dependency_unavailable', count: 1 },
      { probe: 'database_write', outcome: 'skipped', errorCategory: 'dependency_unavailable', count: 1 },
      { probe: 'queue', outcome: 'success', errorCategory: 'none', count: 1 },
    ]));
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(/operator|secret|db\.internal|5432/u);
  });

  it('records timeout cancellation and retains the abandoned gauge until work settles', async () => {
    jest.useFakeTimers();
    const logger = { log: jest.fn(), warn: jest.fn(), debug: jest.fn() };
    const telemetry = new HealthProbeTelemetry({ logger, monotonicNow: () => 0 });
    let signal: AbortSignal | undefined;
    let settleWork!: () => void;
    const work = new Promise<void>((resolve) => {
      settleWork = resolve;
    });

    try {
      const pending = probeReadiness({
        pingDatabase: (currentSignal) => {
          signal = currentSignal;
          return work;
        },
        pingRedis: () => Promise.resolve('PONG'),
      }, telemetry);
      const outcome = expect(pending).resolves.toMatchObject({
        status: 'fail',
        checks: { database: 'fail', redis: 'ok' },
      });
      await jest.advanceTimersByTimeAsync(readinessTimeouts.databaseMs);
      await outcome;

      expect(signal?.aborted).toBe(true);
      expect(telemetry.snapshot()).toMatchObject({
        inFlight: { database: 1 },
        abandoned: { database: 1 },
        cancellationRequests: { database: 1 },
      });
      expect(telemetry.snapshot().probeResults).toContainEqual({
        probe: 'database',
        outcome: 'failure',
        errorCategory: 'timeout',
        count: 1,
      });

      settleWork();
      await Promise.resolve();
      await Promise.resolve();
      expect(telemetry.snapshot()).toMatchObject({
        inFlight: { database: 0 },
        abandoned: { database: 0 },
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('distinguishes malformed, future, stale, missing and Redis heartbeat categories', () => {
    const nowMs = Date.parse('2026-10-29T12:00:00.000Z');
    const staleSeconds = 120;
    const result = (lastHeartbeatAt: string | null) =>
      evaluateWorkerHeartbeat({ lastHeartbeatAt, nowMs, staleSeconds });

    expect(workerHeartbeatTelemetryCategory({ lastHeartbeatAt: null, nowMs }, result(null))).toBe('missing');
    expect(workerHeartbeatTelemetryCategory({ lastHeartbeatAt: 'not-a-date', nowMs }, result('not-a-date'))).toBe('malformed');
    const future = new Date(nowMs + workerHeartbeatFutureSkewToleranceMs + 1).toISOString();
    expect(workerHeartbeatTelemetryCategory({ lastHeartbeatAt: future, nowMs }, result(future))).toBe('future');
    const stale = new Date(nowMs - 121_000).toISOString();
    expect(workerHeartbeatTelemetryCategory({ lastHeartbeatAt: stale, nowMs }, result(stale))).toBe('stale');
    expect(workerHeartbeatTelemetryCategory(
      { lastHeartbeatAt: null, nowMs },
      { status: 'fail', reason: 'redis_unavailable', heartbeatAgeSeconds: null },
    )).toBe('redis_unavailable');
    expect(classifyHealthProbeError(Object.assign(new Error('secret'), { name: 'AbortError' }))).toBe('cancelled');
    expect(classifyHealthProbeError(Object.assign(new Error('pool timeout'), { code: 'P2024' }))).toBe('timeout');
    expect(classifyHealthProbeError(Object.assign(new Error('query timeout'), {
      code: 'P2010',
      meta: { code: '57014', message: 'sensitive database detail' },
    }))).toBe('timeout');
    expect(classifyHealthProbeError(Object.assign(new Error('socket timeout'), { code: 'ETIMEDOUT' }))).toBe('timeout');
    expect(classifyHealthProbeError(Object.assign(new Error('cancelled'), { code: 'ECANCELED' }))).toBe('cancelled');
    expect(classifyHealthProbeError(new Error('raw dependency details'))).toBe('dependency_error');
  });

  it('records cache hits and a successful in-flight probe that outlives its TTL', async () => {
    let clock = 0;
    const telemetry = new HealthProbeTelemetry({
      logger: { log: jest.fn(), warn: jest.fn(), debug: jest.fn() },
      monotonicNow: () => clock,
    });
    const healthyCache = new CachedProbe(
      async () => ({ status: 'ok' }),
      100,
      () => clock,
      () => 0,
      { telemetry, cacheName: 'readiness' },
    );
    await healthyCache.get();
    await healthyCache.get();

    let resolveWorker!: (value: { status: 'ok' }) => void;
    const workerWork = new Promise<{ status: 'ok' }>((resolve) => {
      resolveWorker = resolve;
    });
    const workerCache = new CachedProbe(
      () => workerWork,
      100,
      () => clock,
      () => 0,
      { telemetry, cacheName: 'worker' },
    );
    const firstWorkerRead = workerCache.get();
    clock = 101;
    const overlappingWorkerRead = workerCache.get();
    expect(overlappingWorkerRead).toBe(firstWorkerRead);
    resolveWorker({ status: 'ok' });
    await Promise.all([firstWorkerRead, overlappingWorkerRead]);

    let resolveDegraded!: (value: { status: 'degraded' }) => void;
    const degradedWork = new Promise<{ status: 'degraded' }>((resolve) => {
      resolveDegraded = resolve;
    });
    const degradedCache = new CachedProbe(
      () => degradedWork,
      100,
      () => clock,
      () => 0,
      { telemetry, cacheName: 'readiness' },
    );
    const firstDegradedRead = degradedCache.get();
    clock = 202;
    const overlappingDegradedRead = degradedCache.get();
    resolveDegraded({ status: 'degraded' });
    await Promise.all([firstDegradedRead, overlappingDegradedRead]);

    expect(telemetry.snapshot().cacheEvents).toEqual([
      { cache: 'readiness', event: 'miss', count: 2 },
      { cache: 'readiness', event: 'hit', count: 1 },
      { cache: 'worker', event: 'miss', count: 1 },
      { cache: 'worker', event: 'in_flight', count: 1 },
      { cache: 'worker', event: 'stale_success', count: 1 },
      { cache: 'readiness', event: 'in_flight', count: 1 },
      { cache: 'readiness', event: 'stale_success', count: 1 },
    ]);
  });
});
