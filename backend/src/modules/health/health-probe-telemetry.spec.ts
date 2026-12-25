import {
  HealthProbeTelemetry,
  healthProbeTelemetryLogContext,
} from './health-probe-telemetry';

type RecordingLogger = {
  log: jest.Mock;
  warn: jest.Mock;
  debug: jest.Mock;
};

function recordingLogger(): RecordingLogger {
  return {
    log: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
  };
}

describe('HealthProbeTelemetry', () => {
  it('records closed probe labels and a bounded duration histogram without exception text', () => {
    const logger = recordingLogger();
    const telemetry = new HealthProbeTelemetry({ logger });

    telemetry.recordProbe('database', 'failure', 'timeout', 123.46);

    const snapshot = telemetry.snapshot();
    expect(snapshot.probeResults).toEqual([
      { probe: 'database', outcome: 'failure', errorCategory: 'timeout', count: 1 },
    ]);
    expect(snapshot.durations.database).toMatchObject({ count: 1, sumMs: 123.5 });
    expect(snapshot.durations.database.buckets).toEqual([0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1]);
    expect(snapshot.durations.database.buckets.at(-1)).toBe(snapshot.durations.database.count);
    expect(
      snapshot.durations.database.buckets.every(
        (count, index, buckets) => index === 0 || count >= buckets[index - 1]!,
      ),
    ).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      'health_probe probe=database outcome=failure error_category=timeout duration_ms=123.5',
      healthProbeTelemetryLogContext,
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(/password|host|exception|token/iu);
  });

  it('normalizes runtime label drift to fixed fallback values', () => {
    const logger = recordingLogger();
    const telemetry = new HealthProbeTelemetry({ logger });

    telemetry.recordProbe(
      '/tenant/secret?token=abc' as never,
      'failure',
      'secret-error-string' as never,
      9,
    );

    expect(telemetry.snapshot().probeResults).toEqual([
      { probe: 'other', outcome: 'failure', errorCategory: 'dependency_error', count: 1 },
    ]);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('/tenant/secret');
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('token=abc');
  });

  it('tracks in-flight, timeout cancellation and abandoned work until it settles', () => {
    const logger = recordingLogger();
    const telemetry = new HealthProbeTelemetry({ logger });

    telemetry.operationStarted('redis');
    telemetry.operationCancelRequested('redis', true);
    expect(telemetry.snapshot()).toMatchObject({
      inFlight: { redis: 1 },
      abandoned: { redis: 1 },
      cancellationRequests: { redis: 1 },
    });

    telemetry.operationSettled('redis', true);
    expect(telemetry.snapshot()).toMatchObject({
      inFlight: { redis: 0 },
      abandoned: { redis: 0 },
      cancellationRequests: { redis: 1 },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      'health_probe_cancel_requested probe=redis error_category=timeout in_flight=1 abandoned=1 cancellation_requests=1',
      healthProbeTelemetryLogContext,
    );
    expect(logger.log).toHaveBeenCalledWith(
      'health_probe_abandoned_settled probe=redis in_flight=0 abandoned=0',
      healthProbeTelemetryLogContext,
    );
  });

  it('aggregates cache hit, miss, in-flight and stale-success events in bounded local logs', () => {
    const logger = recordingLogger();
    const telemetry = new HealthProbeTelemetry({ logger, monotonicNow: () => 0 });

    telemetry.recordCacheEvent('readiness', 'hit');
    telemetry.recordCacheEvent('readiness', 'miss');
    telemetry.recordCacheEvent('readiness', 'in_flight');
    telemetry.recordCacheEvent('readiness', 'stale_success');
    telemetry.flushCacheMetrics();

    expect(telemetry.snapshot().cacheEvents).toEqual([
      { cache: 'readiness', event: 'hit', count: 1 },
      { cache: 'readiness', event: 'miss', count: 1 },
      { cache: 'readiness', event: 'in_flight', count: 1 },
      { cache: 'readiness', event: 'stale_success', count: 1 },
    ]);
    expect(logger.debug).toHaveBeenCalledWith(
      'health_probe_cache_metrics cache=readiness hit=1 miss=1 in_flight=1 stale_success=1 window_ms=0',
      healthProbeTelemetryLogContext,
    );
  });

  it('logs only bounded readiness transitions and does not repeat an unchanged state', () => {
    const logger = recordingLogger();
    const telemetry = new HealthProbeTelemetry({ logger });

    telemetry.recordReadinessTransition('fail', 'draining', 'lifecycle_draining');
    telemetry.recordReadinessTransition('fail', 'draining', 'lifecycle_draining');
    telemetry.recordReadinessTransition('ok', 'ready', 'none');

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'health_readiness_transition from=unknown to=fail lifecycle=draining reason=lifecycle_draining',
      healthProbeTelemetryLogContext,
    );
    expect(logger.log).toHaveBeenCalledWith(
      'health_readiness_transition from=fail to=ok lifecycle=ready reason=none',
      healthProbeTelemetryLogContext,
    );
    expect(telemetry.snapshot().readinessTransitions).toEqual([
      { status: 'fail', lifecycle: 'draining', reason: 'lifecycle_draining', count: 1 },
      { status: 'ok', lifecycle: 'ready', reason: 'none', count: 1 },
    ]);
  });
});
