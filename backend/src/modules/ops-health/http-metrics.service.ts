import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import type Redis from 'ioredis';
import { normalizeHttpRouteLabel, type HttpRouteLabelRequest } from '../../common/observability/http-route-label';
import { RedisService } from '../../common/redis/redis.service';
import { eventLoopGaugeTtlSeconds, httpCounterTtlSeconds, opsRedisKeys } from './ops-state.store';

const flushEveryMs = 5_000;
const eventLoopReportEveryMs = 60_000;

function scheduleInterval(callback: () => void, delayMs: number): NodeJS.Timeout {
  return setInterval(callback, delayMs);
}

export const recordEventLoopMaximumLua = `
local sample = tonumber(ARGV[1])
local current = tonumber(redis.call('GET', KEYS[1]))
if current == nil or sample > current then
  redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
else
  redis.call('EXPIRE', KEYS[1], ARGV[2])
end
return 1
`;

/** Store the cluster-wide max for one minute, not a per-process UUID key. */
export async function recordEventLoopLagSample(
  redis: Pick<Redis, 'eval'>,
  meanMs: number,
  nowMs: number = Date.now(),
): Promise<void> {
  if (!Number.isFinite(meanMs) || meanMs < 0) return;
  const minute = Math.floor(nowMs / 60_000);
  await redis.eval(
    recordEventLoopMaximumLua,
    1,
    opsRedisKeys.eventLoop(minute),
    meanMs.toFixed(1),
    eventLoopGaugeTtlSeconds,
  );
}

/**
 * Paket 2.7 (§4.3, §4.6): per-minute request and 5xx counters for the alarm
 * and the dashboard graph, plus the API event-loop delay. Counts are kept in
 * memory and flushed every 5 s in one pipeline, so a request costs no Redis
 * round trip; if Redis is down the counts are dropped silently. `/health/*`
 * is not counted (monitors would otherwise measure themselves). The existing
 * log-only monitors (RequestMetricsMiddleware, event-loop-lag.monitor) stay as
 * they are; this adds the shared, alarm-ready numbers.
 */
@Injectable()
export class HttpMetricsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('HttpMetrics');
  private pending = new Map<number, { total: number; errors5xx: number }>();
  private flushTimer: NodeJS.Timeout | null = null;
  private loopTimer: NodeJS.Timeout | null = null;
  private histogram: IntervalHistogram | null = null;
  private warnedAt = 0;

  constructor(private readonly redis: RedisService) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test') return;
    this.flushTimer = scheduleInterval(() => void this.flush(), flushEveryMs);
    this.flushTimer.unref();
    this.histogram = monitorEventLoopDelay({ resolution: 20 });
    this.histogram.enable();
    this.loopTimer = scheduleInterval(() => void this.reportEventLoop(), eventLoopReportEveryMs);
    this.loopTimer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.flushTimer !== null) clearInterval(this.flushTimer);
    if (this.loopTimer !== null) clearInterval(this.loopTimer);
    this.histogram?.disable();
    await this.flush();
  }

  record(path: string, statusCode: number, nowMs: number = Date.now()): void {
    if (path === '/health' || path.startsWith('/health/') || path.startsWith('/api/health')) return;
    const minute = Math.floor(nowMs / 60_000);
    const entry = this.pending.get(minute) ?? { total: 0, errors5xx: 0 };
    entry.total += 1;
    if (statusCode >= 500) entry.errors5xx += 1;
    this.pending.set(minute, entry);
  }

  async flush(): Promise<void> {
    if (this.pending.size === 0) return;
    const batch = this.pending;
    this.pending = new Map();
    try {
      const pipeline = this.redis.getClient().pipeline();
      for (const [minute, counts] of batch) {
        pipeline.incrby(opsRedisKeys.httpTotal(minute), counts.total);
        pipeline.expire(opsRedisKeys.httpTotal(minute), httpCounterTtlSeconds);
        if (counts.errors5xx > 0) {
          pipeline.incrby(opsRedisKeys.http5xx(minute), counts.errors5xx);
          pipeline.expire(opsRedisKeys.http5xx(minute), httpCounterTtlSeconds);
        }
      }
      await pipeline.exec();
    } catch (error) {
      this.warnOnce(error);
    }
  }

  private async reportEventLoop(): Promise<void> {
    const histogram = this.histogram;
    if (histogram === null) return;
    const meanMs = histogram.mean / 1e6;
    histogram.reset();
    if (!Number.isFinite(meanMs)) return;
    try {
      await recordEventLoopLagSample(this.redis.getClient(), meanMs);
    } catch (error) {
      this.warnOnce(error);
    }
  }

  private warnOnce(error: unknown): void {
    const now = Date.now();
    if (now - this.warnedAt < 300_000) return;
    this.warnedAt = now;
    this.logger.warn(`http_metrics_flush_failed reason=${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`);
  }
}

type MinimalResponse = { readonly statusCode?: number; once(event: 'finish', listener: () => void): unknown };
type MinimalRequest = HttpRouteLabelRequest;

/** Express-style middleware bound in `main.ts`; route is read after dispatch. */
export function createHttpMetricsMiddleware(metrics: Pick<HttpMetricsService, 'record'>) {
  return (request: MinimalRequest, response: MinimalResponse, next: () => void): void => {
    response.once('finish', () => {
      metrics.record(normalizeHttpRouteLabel(request), response.statusCode ?? 0);
    });
    next();
  };
}
