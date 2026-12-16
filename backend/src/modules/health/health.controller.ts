import { Controller, Get, Optional, Res } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../common/prisma/prisma.service';
import { schemaCompatibilityQuery } from '../../common/database/database-runtime-contract';
import { RedisService } from '../../common/redis/redis.service';
import {
  integrationQueueName,
  workerHeartbeatRedisKey,
} from '../integration-queue/integration-queue.constants';
import { readAuditAnchorRuntimeStatus } from '../audit-log/audit-anchor-runtime.service';
import { WebsocketAdapterHealthService } from '../websocket/websocket-adapter-health.service';
import { readE2ETargetAttestation } from '../../common/database/e2e-target-attestation';
import { probeDatabaseWrite } from './database-write-probe';
import { probeQueueWrite, queueProbeDependencies } from './queue-write-probe';
import { readDeployedRevision } from './deployed-revision';
import {
  CachedProbe,
  defaultWorkerHeartbeatStaleSeconds,
  evaluateWorkerHeartbeat,
  probeReadiness,
  readinessCacheMs,
  readinessTimeouts,
  withTimeout,
  withWebsocketAdapterHealth,
  type ReadinessResult,
  type WorkerProbeResult,
} from './health-probes';

type StatusResponse = { status(code: number): unknown };

/**
 * `/health` stays a pure liveness probe: no database, no Redis, no network. Since
 * 2026-12-01 it also names the running build (`commit`, `startedAt`) so the
 * post-merge browser gate can tell "the stack answers" from "the merged commit is
 * live" before it measures anything (`deployed-revision.ts`).
 *
 * `/health/ready` (W1.10, `BA-xcut-12`) proves seven things, not two:
 *
 *   fatal (503):      database, schema (sentinel), redis (read), auditAnchor,
 *                     websocketAdapter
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
 * real breakage. `/health/worker` exposes heartbeat age.
 *
 * Database/Redis checks are cached for 5 s; adapter state is read per request.
 */
@Controller('health')
export class HealthController {
  private readonly readiness: CachedProbe<ReadinessResult>;
  private readonly worker: CachedProbe<WorkerProbeResult>;

  constructor(
    prisma: PrismaService,
    redis: RedisService,
    private readonly websocketAdapterHealth: WebsocketAdapterHealthService,
    /*
      Optional so the API can boot in the module tests and in deployments that
      assemble the health module without the queue (the worker owns the processors,
      the API only enqueues). When it is absent the queue check reports `ok` — the
      same contract `probeReadiness` has for an uninjected dependency.
    */
    @Optional() @InjectQueue(integrationQueueName) private readonly queue?: Queue,
  ) {
    this.readiness = new CachedProbe(
      () =>
        probeReadiness({
          pingDatabase: async () => {
            await prisma.$queryRaw`SELECT 1`;
          },
          checkSchema: async () => {
            const compatibility = schemaCompatibilityQuery();
            const rows = await prisma.$queryRawUnsafe<Array<{ compatible: boolean }>>(
              compatibility.text,
              ...compatibility.values,
            );
            if (rows[0]?.compatible !== true) throw new Error('database schema is not compatible');
          },
          writeDatabase: () => probeDatabaseWrite(prisma, randomUUID()),
          pingRedis: () => redis.getClient().ping(),
          writeQueue:
            this.queue === undefined
              ? undefined
              : () => probeQueueWrite(queueProbeDependencies(this.queue as Queue)),
          auditAnchorReady: () => readAuditAnchorRuntimeStatus().ready,
        }),
      readinessCacheMs,
    );
    this.worker = new CachedProbe(async () => {
      let lastHeartbeatAt: string | null = null;
      try {
        lastHeartbeatAt = await withTimeout(() => redis.getClient().get(workerHeartbeatRedisKey), readinessTimeouts.redisMs);
      } catch {
        lastHeartbeatAt = null;
      }
      return evaluateWorkerHeartbeat({
        lastHeartbeatAt,
        nowMs: Date.now(),
        staleSeconds: defaultWorkerHeartbeatStaleSeconds,
      });
    }, readinessCacheMs);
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
  async getReadiness(@Res({ passthrough: true }) response: StatusResponse): Promise<ReadinessResult> {
    const cachedDependencies = await this.readiness.get();
    // Adapter health changes on Redis events/probe results, so do not let the
    // five-second dependency cache delay either a degraded or recovered signal.
    const result = withWebsocketAdapterHealth(
      cachedDependencies,
      this.websocketAdapterHealth.isReady(),
    );
    // 'degraded' is deliberately 200: it is in rotation and it says so in the body.
    if (result.status === 'fail') response.status(503);
    return result;
  }

  @Get('worker')
  async getWorker(@Res({ passthrough: true }) response: StatusResponse): Promise<WorkerProbeResult> {
    const result = await this.worker.get();
    if (result.status !== 'ok') response.status(503);
    return result;
  }
}
