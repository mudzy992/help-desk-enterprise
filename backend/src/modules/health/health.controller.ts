import { Controller, Get, Optional, Res } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { HealthProbeReadinessReason } from '../../common/observability/metric-cardinality.contract';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
import {
  integrationQueueName,
  workerHeartbeatRedisKey,
} from '../integration-queue/integration-queue.constants';
import {
  resolveWorkerHeartbeatStaleSeconds,
  workerHeartbeatStaleSecondsRedisKey,
} from '../settings/worker-heartbeat-staleness';
import { readAuditAnchorRuntimeStatus } from '../audit-log/audit-anchor-runtime.service';
import { WebsocketAdapterHealthService } from '../websocket/websocket-adapter-health.service';
import { readE2ETargetAttestation } from '../../common/database/e2e-target-attestation';
import { probeDatabaseWrite } from './database-write-probe';
import { probeSchemaCompatibility } from './schema-compatibility-probe';
import { runReadinessDatabaseProbe } from './readiness-database-probe';
import { probeQueueWriteOnIsolatedRedis } from './queue-write-probe';
import { withReadinessRedisProbe } from './readiness-redis-probe';
import { readDeployedRevision } from './deployed-revision';
import { ApiLifecycleService } from './api-lifecycle.service';
import {
  CachedProbe,
  classifyHealthProbeError,
  evaluateWorkerHeartbeat,
  lifecycleBlockedReadiness,
  probeReadiness,
  readinessCacheMs,
  readinessTimeouts,
  toWorkerHealthResponse,
  withApplicationLifecycle,
  withTimeout,
  withWebsocketAdapterHealth,
  workerHeartbeatTelemetryCategory,
  type ApplicationReadinessResult,
  type ReadinessResult,
  type WorkerHealthResponse,
  type WorkerProbeResult,
} from './health-probes';
import { HealthProbeTelemetry } from './health-probe-telemetry';

type StatusResponse = { status(code: number): unknown };

function readinessTelemetryReason(
  result: ApplicationReadinessResult,
): HealthProbeReadinessReason {
  if (result.lifecycle === 'starting') return 'lifecycle_starting';
  if (result.lifecycle === 'draining') return 'lifecycle_draining';
  if (result.checks.database === 'fail') return 'database';
  if (result.checks.redis === 'fail') return 'redis';
  if (result.checks.schema === 'fail') return 'schema';
  if (result.checks.auditAnchor === 'fail') return 'audit_anchor';
  if (result.checks.websocketAdapter === 'fail') return 'websocket_adapter';
  if (result.checks.databaseWrite === 'fail') return 'database_write';
  if (result.checks.queue === 'fail') return 'queue';
  return 'none';
}

/**
 * `/health` stays a pure liveness probe: no database, no Redis, no network. Since
 * 2026-12-01 it also names the running build (`commit`, `startedAt`) so the
 * post-merge browser gate can tell "the stack answers" from "the merged commit is
 * live" before it measures anything (`deployed-revision.ts`).
 *
 * `/health/ready` (W1.10, `BA-xcut-12`) checks dependencies and the API
 * lifecycle. Startup/draining is checked before dependency probes and returns
 * immediately; a ready instance keeps the existing dependency semantics.
 *
 *   fatal (503):      lifecycle, database, schema (sentinel), redis (read),
 *                     auditAnchor, websocketAdapter
 *   degraded (200):   databaseWrite (insert + read back + rollback) and queue
 *                     (add + get + remove on the real `integration` queue)
 *
 * The two classes answer different questions. A fatal check means this instance
 * cannot serve traffic at all; a degraded check means it serves traffic but a write
 * path is broken — a read-only database replica, a Redis that refuses writes, a
 * queue the worker no longer reads. Pulling the instance out of rotation for the
 * second class would turn "the queue is down" into a full outage, which is the
 * opposite of what the installation's fail-open design promises
 * (`ops/runbook/redis-down.md`); reporting it as `ok` (the old behaviour) hides a
 * real breakage.
 *
 * `/health/worker` returns a minimal status and a closed failure category; the
 * exact heartbeat age stays internal. Dependency checks are cached for 5 s;
 * adapter and API lifecycle state are read per request.
 */
@Controller('health')
export class HealthController {
  private readonly readiness: CachedProbe<ReadinessResult>;
  private readonly worker: CachedProbe<WorkerProbeResult>;
  private readonly telemetry: HealthProbeTelemetry;
  private readonly queueProbeJobId = `health-readiness-${randomUUID()}`;

  constructor(
    prisma: PrismaService,
    redis: RedisService,
    private readonly websocketAdapterHealth: WebsocketAdapterHealthService,
    private readonly apiLifecycle: ApiLifecycleService,
    @InjectQueue(integrationQueueName) private readonly queue: Queue,
    @Optional() telemetry?: HealthProbeTelemetry,
  ) {
    this.telemetry = telemetry ?? new HealthProbeTelemetry();
    this.readiness = new CachedProbe(
      () =>
        probeReadiness({
          pingDatabase: (signal) =>
            runReadinessDatabaseProbe(
              prisma,
              async (tx) => {
                await tx.$queryRawUnsafe('SELECT 1');
              },
              { signal },
            ),
          checkSchema: (signal) => probeSchemaCompatibility(prisma, signal),
          writeDatabase: (signal) => probeDatabaseWrite(prisma, randomUUID(), signal),
          pingRedis: (signal) =>
            withReadinessRedisProbe(
              redis.getClient(),
              signal,
              readinessTimeouts.redisMs,
              (client) => client.ping(),
            ),
          writeQueue: (signal) =>
            probeQueueWriteOnIsolatedRedis({
              source: redis.getClient(),
              signal,
              timeoutMs: readinessTimeouts.writeMs,
              queuePrefix: this.queue.opts.prefix,
              queueName: integrationQueueName,
              probeJobId: this.queueProbeJobId,
            }),
          auditAnchorReady: () => readAuditAnchorRuntimeStatus().ready,
        }, this.telemetry),
      readinessCacheMs,
      undefined,
      undefined,
      { telemetry: this.telemetry, cacheName: 'readiness' },
    );
    this.worker = new CachedProbe(async () => {
      const startedAt = performance.now();
      let lastHeartbeatAt: string | null = null;
      let configuredStaleSeconds: unknown;
      try {
        const values = await withTimeout(
          (signal) =>
            withReadinessRedisProbe(
              redis.getClient(),
              signal,
              readinessTimeouts.redisMs,
              (client) =>
                client.mget(
                  workerHeartbeatRedisKey,
                  workerHeartbeatStaleSecondsRedisKey,
                ),
            ),
          readinessTimeouts.redisMs,
          {
            started: () => this.telemetry.operationStarted('worker_heartbeat'),
            cancelRequested: (abandoned) =>
              this.telemetry.operationCancelRequested('worker_heartbeat', abandoned),
            settled: (wasAbandoned) =>
              this.telemetry.operationSettled('worker_heartbeat', wasAbandoned),
          },
        );
        lastHeartbeatAt = values[0] ?? null;
        configuredStaleSeconds = values[1];
      } catch (error) {
        const errorCategory = classifyHealthProbeError(error);
        this.telemetry.recordProbe(
          'worker_heartbeat',
          'failure',
          errorCategory === 'timeout' || errorCategory === 'cancelled'
            ? errorCategory
            : 'redis_unavailable',
          performance.now() - startedAt,
        );
        return {
          status: 'fail',
          heartbeatAgeSeconds: null,
          reason: 'redis_unavailable',
        };
      }
      const nowMs = Date.now();
      const result = evaluateWorkerHeartbeat({
        lastHeartbeatAt,
        nowMs,
        staleSeconds: resolveWorkerHeartbeatStaleSeconds(
          configuredStaleSeconds,
        ),
      });
      this.telemetry.recordProbe(
        'worker_heartbeat',
        result.status === 'ok' ? 'success' : 'failure',
        workerHeartbeatTelemetryCategory({ lastHeartbeatAt, nowMs }, result),
        performance.now() - startedAt,
      );
      return result;
    }, readinessCacheMs, undefined, undefined, {
      telemetry: this.telemetry,
      cacheName: 'worker',
    });
  }

  @Get()
  getHealth(): { readonly status: 'ok'; readonly commit: string | null; readonly startedAt: string } {
    return { status: 'ok', ...readDeployedRevision() };
  }

  /**
   * Safe target evidence for E2E runners. Production and unmarked deployments
   * always return 404; the positive response contains only a disposable-target
   * id, declared non-production environment, database name and W1.5 fingerprint.
   */
  @Get('e2e-target')
  getE2ETarget(@Res({ passthrough: true }) response: StatusResponse) {
    const attestation = readE2ETargetAttestation();
    if (attestation === null) {
      response.status(404);
      return { status: 'unavailable' } as const;
    }
    return attestation;
  }

  @Get('ready')
  async getReadiness(@Res({ passthrough: true }) response: StatusResponse): Promise<ApplicationReadinessResult> {
    const lifecycle = this.apiLifecycle.getState();
    if (lifecycle !== 'ready') {
      // Do not make the load balancer wait on dependencies that may be closing.
      response.status(503);
      const blocked = lifecycleBlockedReadiness(lifecycle);
      this.telemetry.recordReadinessTransition(
        blocked.status,
        blocked.lifecycle,
        readinessTelemetryReason(blocked),
      );
      return blocked;
    }

    const cachedDependencies = await this.readiness.get();
    // Adapter and lifecycle health change independently of dependency probes, so
    // never let the five-second dependency cache delay their transition signals.
    const websocketAdapterReady = this.websocketAdapterHealth.isReady();
    this.telemetry.recordProbe(
      'websocket_adapter',
      websocketAdapterReady ? 'success' : 'failure',
      websocketAdapterReady ? 'none' : 'dependency_unavailable',
      0,
    );
    const withAdapter = withWebsocketAdapterHealth(
      cachedDependencies,
      websocketAdapterReady,
    );
    const result = withApplicationLifecycle(
      withAdapter,
      this.apiLifecycle.getState(),
    );
    this.telemetry.recordReadinessTransition(
      result.status,
      result.lifecycle,
      readinessTelemetryReason(result),
    );
    // 'degraded' is deliberately 200: only a ready instance stays in rotation.
    if (result.status === 'fail') response.status(503);
    return result;
  }

  @Get('worker')
  async getWorker(@Res({ passthrough: true }) response: StatusResponse): Promise<WorkerHealthResponse> {
    const result = toWorkerHealthResponse(await this.worker.get());
    if (result.status !== 'ok') response.status(503);
    return result;
  }
}
