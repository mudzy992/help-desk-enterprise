import { Logger } from '@nestjs/common';
import { performance } from 'node:perf_hooks';
import {
  metricLabelValues,
  type HealthProbeCacheEvent,
  type HealthProbeCacheName,
  type HealthProbeLifecycleState,
  type HealthProbeMetricErrorCategory,
  type HealthProbeMetricName,
  type HealthProbeMetricOutcome,
  type HealthProbeReadinessReason,
  type HealthProbeReadinessStatus,
} from '../../common/observability/metric-cardinality.contract';

export type HealthProbeTelemetryLogger = {
  log(message: string, context?: string): void;
  warn(message: string, context?: string): void;
  debug?(message: string, context?: string): void;
};

export type HealthProbeTelemetryOptions = {
  readonly logger?: HealthProbeTelemetryLogger;
  readonly monotonicNow?: () => number;
  readonly cacheSummaryIntervalMs?: number;
};

export type HealthProbeDurationSnapshot = {
  readonly count: number;
  readonly sumMs: number;
  /** Finite `le` buckets followed by one +Inf bucket; numeric durations are not labels. */
  readonly buckets: readonly number[];
};

export type HealthProbeTelemetrySnapshot = {
  readonly probeResults: readonly {
    readonly probe: HealthProbeMetricName;
    readonly outcome: HealthProbeMetricOutcome;
    readonly errorCategory: HealthProbeMetricErrorCategory;
    readonly count: number;
  }[];
  readonly durations: Readonly<Record<HealthProbeMetricName, HealthProbeDurationSnapshot>>;
  readonly cacheEvents: readonly {
    readonly cache: HealthProbeCacheName;
    readonly event: HealthProbeCacheEvent;
    readonly count: number;
  }[];
  readonly inFlight: Readonly<Record<HealthProbeMetricName, number>>;
  readonly abandoned: Readonly<Record<HealthProbeMetricName, number>>;
  readonly cancellationRequests: Readonly<Record<HealthProbeMetricName, number>>;
  readonly readinessTransitions: readonly {
    readonly status: HealthProbeReadinessStatus;
    readonly lifecycle: HealthProbeLifecycleState;
    readonly reason: HealthProbeReadinessReason;
    readonly count: number;
  }[];
};

export const healthProbeTelemetryLogContext = 'HealthProbeTelemetry';
const defaultCacheSummaryIntervalMs = 60_000;
const maximumLoggedDurationMs = 1_000_000_000;

const cacheEventOrder: readonly HealthProbeCacheEvent[] = metricLabelValues.healthProbeCacheEvents;

function boundedEnum<T extends readonly string[]>(
  value: unknown,
  allowed: T,
  fallback: T[number],
): T[number] {
  return typeof value === 'string' && allowed.includes(value as T[number])
    ? (value as T[number])
    : fallback;
}

function readCount(map: ReadonlyMap<string, number>, key: string): number {
  return map.get(key) ?? 0;
}

function safeDurationMs(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(Math.min(value, maximumLoggedDurationMs) * 10) / 10;
}

function safeCounter(value: number): number {
  if (!Number.isFinite(value)) return Number.MAX_SAFE_INTEGER;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(value)));
}

function safeDurationSum(value: number): number {
  if (!Number.isFinite(value) || value < 0) return Number.MAX_SAFE_INTEGER;
  return Math.round(Math.min(value, Number.MAX_SAFE_INTEGER) * 10) / 10;
}

/**
 * Process-local, dependency-free health telemetry. All metric dimensions come
 * from the shared finite-label contract; error objects, request data, heartbeat
 * values and dependency addresses are intentionally never accepted here.
 */
export class HealthProbeTelemetry {
  private readonly logger: HealthProbeTelemetryLogger;
  private readonly monotonicNow: () => number;
  private readonly cacheSummaryIntervalMs: number;
  private readonly probeCounts = new Map<string, number>();
  private readonly durationStats = new Map<HealthProbeMetricName, {
    count: number;
    sumMs: number;
    buckets: number[];
  }>();
  private readonly cacheCounts = new Map<string, number>();
  private readonly cacheWindowCounts = new Map<string, number>();
  private readonly inFlight = new Map<HealthProbeMetricName, number>();
  private readonly abandoned = new Map<HealthProbeMetricName, number>();
  private readonly cancellationRequests = new Map<HealthProbeMetricName, number>();
  private readonly readinessCounts = new Map<string, number>();
  private cacheWindowStartedAt: number;
  private lastReadinessState: {
    readonly status: HealthProbeReadinessStatus;
    readonly lifecycle: HealthProbeLifecycleState;
    readonly reason: HealthProbeReadinessReason;
  } | null = null;

  constructor(options: HealthProbeTelemetryOptions = {}) {
    this.logger = options.logger ?? new Logger(healthProbeTelemetryLogContext);
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.cacheSummaryIntervalMs =
      Number.isFinite(options.cacheSummaryIntervalMs) && (options.cacheSummaryIntervalMs ?? 0) > 0
        ? options.cacheSummaryIntervalMs ?? defaultCacheSummaryIntervalMs
        : defaultCacheSummaryIntervalMs;
    this.cacheWindowStartedAt = this.readMonotonicNow();

    for (const probe of metricLabelValues.healthProbeNames) {
      this.durationStats.set(probe, {
        count: 0,
        sumMs: 0,
        buckets: Array.from({ length: metricLabelValues.healthProbeDurationBucketsMs.length + 1 }, () => 0),
      });
      this.inFlight.set(probe, 0);
      this.abandoned.set(probe, 0);
      this.cancellationRequests.set(probe, 0);
    }
  }

  recordProbe(
    probe: HealthProbeMetricName,
    outcome: HealthProbeMetricOutcome,
    errorCategory: HealthProbeMetricErrorCategory,
    durationMs: number,
  ): void {
    const safeProbe = boundedEnum(probe, metricLabelValues.healthProbeNames, 'other');
    const safeOutcome = boundedEnum(outcome, metricLabelValues.healthProbeOutcomes, 'skipped');
    const safeCategory = boundedEnum(
      errorCategory,
      metricLabelValues.healthProbeErrorCategories,
      'dependency_error',
    );
    const duration = safeDurationMs(durationMs);
    const key = `${safeProbe}|${safeOutcome}|${safeCategory}`;
    this.probeCounts.set(key, safeCounter(readCount(this.probeCounts, key) + 1));

    const durationStat = this.durationStats.get(safeProbe);
    if (durationStat !== undefined) {
      durationStat.count = safeCounter(durationStat.count + 1);
      durationStat.sumMs = safeDurationSum(durationStat.sumMs + duration);
      metricLabelValues.healthProbeDurationBucketsMs.forEach((upperBound, bucketIndex) => {
        if (duration <= upperBound) {
          durationStat.buckets[bucketIndex] = safeCounter(durationStat.buckets[bucketIndex] + 1);
        }
      });
      const infinityBucketIndex = metricLabelValues.healthProbeDurationBucketsMs.length;
      durationStat.buckets[infinityBucketIndex] = safeCounter(
        durationStat.buckets[infinityBucketIndex] + 1,
      );
    }

    const message =
      `health_probe probe=${safeProbe}` +
      ` outcome=${safeOutcome}` +
      ` error_category=${safeCategory}` +
      ` duration_ms=${duration.toFixed(1)}`;
    if (safeOutcome === 'failure') {
      this.write('warn', message);
      return;
    }
    this.write('debug', message);
  }

  operationStarted(probe: HealthProbeMetricName): void {
    const safeProbe = boundedEnum(probe, metricLabelValues.healthProbeNames, 'other');
    this.inFlight.set(safeProbe, safeCounter((this.inFlight.get(safeProbe) ?? 0) + 1));
  }

  operationCancelRequested(probe: HealthProbeMetricName, abandoned: boolean): void {
    const safeProbe = boundedEnum(probe, metricLabelValues.healthProbeNames, 'other');
    this.cancellationRequests.set(
      safeProbe,
      safeCounter((this.cancellationRequests.get(safeProbe) ?? 0) + 1),
    );
    if (abandoned) {
      this.abandoned.set(safeProbe, safeCounter((this.abandoned.get(safeProbe) ?? 0) + 1));
    }
    this.write(
      'warn',
      `health_probe_cancel_requested probe=${safeProbe}` +
        ` error_category=timeout` +
        ` in_flight=${this.inFlight.get(safeProbe) ?? 0}` +
        ` abandoned=${this.abandoned.get(safeProbe) ?? 0}` +
        ` cancellation_requests=${this.cancellationRequests.get(safeProbe) ?? 0}`,
    );
  }

  operationSettled(probe: HealthProbeMetricName, wasAbandoned: boolean): void {
    const safeProbe = boundedEnum(probe, metricLabelValues.healthProbeNames, 'other');
    this.inFlight.set(safeProbe, safeCounter((this.inFlight.get(safeProbe) ?? 0) - 1));
    if (wasAbandoned) {
      this.abandoned.set(safeProbe, safeCounter((this.abandoned.get(safeProbe) ?? 0) - 1));
      this.write(
        'log',
        `health_probe_abandoned_settled probe=${safeProbe}` +
          ` in_flight=${this.inFlight.get(safeProbe) ?? 0}` +
          ` abandoned=${this.abandoned.get(safeProbe) ?? 0}`,
      );
    }
  }

  recordCacheEvent(cache: HealthProbeCacheName, event: HealthProbeCacheEvent): void {
    const safeCache = boundedEnum(cache, metricLabelValues.healthProbeCacheNames, 'readiness');
    const safeEvent = boundedEnum(event, metricLabelValues.healthProbeCacheEvents, 'hit');
    const key = `${safeCache}|${safeEvent}`;
    this.cacheCounts.set(key, safeCounter(readCount(this.cacheCounts, key) + 1));
    this.cacheWindowCounts.set(key, safeCounter(readCount(this.cacheWindowCounts, key) + 1));

    const now = this.readMonotonicNow();
    if (now - this.cacheWindowStartedAt >= this.cacheSummaryIntervalMs) {
      this.flushCacheMetricsAt(now);
    }
  }

  /** Emit one bounded, local aggregate instead of a log line for every monitor hit. */
  flushCacheMetrics(): void {
    this.flushCacheMetricsAt(this.readMonotonicNow());
  }

  recordReadinessTransition(
    status: HealthProbeReadinessStatus,
    lifecycle: HealthProbeLifecycleState,
    reason: HealthProbeReadinessReason,
  ): void {
    const safeStatus = boundedEnum(status, metricLabelValues.healthProbeReadinessStatuses, 'fail');
    const safeLifecycle = boundedEnum(lifecycle, metricLabelValues.healthProbeLifecycleStates, 'ready');
    const safeReason = boundedEnum(reason, metricLabelValues.healthProbeReadinessReasons, 'none');
    const next = { status: safeStatus, lifecycle: safeLifecycle, reason: safeReason };
    const previous = this.lastReadinessState;
    if (
      previous !== null &&
      previous.status === next.status &&
      previous.lifecycle === next.lifecycle &&
      previous.reason === next.reason
    ) {
      return;
    }

    const key = `${safeStatus}|${safeLifecycle}|${safeReason}`;
    this.readinessCounts.set(key, safeCounter(readCount(this.readinessCounts, key) + 1));
    this.lastReadinessState = next;
    const from = previous?.status ?? 'unknown';
    const message =
      `health_readiness_transition from=${from}` +
      ` to=${safeStatus}` +
      ` lifecycle=${safeLifecycle}` +
      ` reason=${safeReason}`;
    this.write(safeStatus === 'fail' ? 'warn' : 'log', message);
  }

  snapshot(): HealthProbeTelemetrySnapshot {
    const probeResults = [...this.probeCounts.entries()].map(([key, count]) => {
      const [probe, outcome, errorCategory] = key.split('|');
      return {
        probe: probe as HealthProbeMetricName,
        outcome: outcome as HealthProbeMetricOutcome,
        errorCategory: errorCategory as HealthProbeMetricErrorCategory,
        count,
      };
    });
    const durations = Object.fromEntries(
      metricLabelValues.healthProbeNames.map((probe) => {
        const current = this.durationStats.get(probe);
        return [probe, {
          count: current?.count ?? 0,
          sumMs: current?.sumMs ?? 0,
          buckets: [...(current?.buckets ?? [])],
        }];
      }),
    ) as unknown as Record<HealthProbeMetricName, HealthProbeDurationSnapshot>;
    const cacheEvents = [...this.cacheCounts.entries()].map(([key, count]) => {
      const [cache, event] = key.split('|');
      return {
        cache: cache as HealthProbeCacheName,
        event: event as HealthProbeCacheEvent,
        count,
      };
    });
    const readinessTransitions = [...this.readinessCounts.entries()].map(([key, count]) => {
      const [status, lifecycle, reason] = key.split('|');
      return {
        status: status as HealthProbeReadinessStatus,
        lifecycle: lifecycle as HealthProbeLifecycleState,
        reason: reason as HealthProbeReadinessReason,
        count,
      };
    });

    return {
      probeResults,
      durations,
      cacheEvents,
      inFlight: this.snapshotMap(this.inFlight),
      abandoned: this.snapshotMap(this.abandoned),
      cancellationRequests: this.snapshotMap(this.cancellationRequests),
      readinessTransitions,
    };
  }

  private flushCacheMetricsAt(now: number): void {
    const windowMs = safeDurationMs(Math.max(0, now - this.cacheWindowStartedAt));
    for (const cache of metricLabelValues.healthProbeCacheNames) {
      const counts = cacheEventOrder.map((event) =>
        readCount(this.cacheWindowCounts, `${cache}|${event}`),
      );
      if (counts.every((count) => count === 0)) continue;
      const [hit, miss, inFlight, staleSuccess] = counts;
      this.write(
        'debug',
        `health_probe_cache_metrics cache=${cache}` +
          ` hit=${hit}` +
          ` miss=${miss}` +
          ` in_flight=${inFlight}` +
          ` stale_success=${staleSuccess}` +
          ` window_ms=${windowMs.toFixed(0)}`,
      );
    }
    this.cacheWindowCounts.clear();
    this.cacheWindowStartedAt = now;
  }

  private snapshotMap(map: ReadonlyMap<HealthProbeMetricName, number>): Record<HealthProbeMetricName, number> {
    return Object.fromEntries(
      metricLabelValues.healthProbeNames.map((probe) => [probe, map.get(probe) ?? 0]),
    ) as Record<HealthProbeMetricName, number>;
  }

  private readMonotonicNow(): number {
    const current = this.monotonicNow();
    return Number.isFinite(current) && current >= 0 ? current : 0;
  }

  private write(level: 'log' | 'warn' | 'debug', message: string): void {
    try {
      if (level === 'warn') {
        this.logger.warn(message, healthProbeTelemetryLogContext);
        return;
      }
      if (level === 'log') {
        this.logger.log(message, healthProbeTelemetryLogContext);
        return;
      }
      if (this.logger.debug !== undefined) {
        this.logger.debug(message, healthProbeTelemetryLogContext);
        return;
      }
      this.logger.log(message, healthProbeTelemetryLogContext);
    } catch {
      // Diagnostic telemetry must never change a health probe's result.
    }
  }
}
