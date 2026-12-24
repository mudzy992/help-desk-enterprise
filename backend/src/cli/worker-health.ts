import "dotenv/config";
import type Redis from "ioredis";
import { createRedisClient } from "../common/redis/create-redis-client";
import { loadRedisConfiguration } from "../common/redis/load-redis-configuration";
import { workerHeartbeatRedisKey } from "../modules/integration-queue/integration-queue.constants";
import {
  evaluateWorkerHeartbeat,
  withTimeout,
  type WorkerHeartbeatEvaluation,
} from "../modules/health/health-probes";
import {
  resolveWorkerHeartbeatStaleSeconds,
  workerHeartbeatStaleSecondsRedisKey,
} from "../modules/settings/worker-heartbeat-staleness";
import { workerLifecycleRedisKey } from "../worker-lifecycle";

/*
  Paket 2.7 (§3.2): Docker healthcheck of the worker container.
    node dist/src/cli/worker-health.js   → exit 0 healthy, 1 unhealthy
  Reads the heartbeat, lifecycle state, and mirrored stale threshold from Redis;
  it deliberately has no database client or database target.
*/

export type WorkerHealthCheckResult = {
  readonly ready: boolean;
  readonly exitCode: 0 | 1;
  readonly line: string;
  readonly heartbeat: WorkerHeartbeatEvaluation;
  readonly lifecycleState: string | null;
};

/** Shared CLI execution path, exported so configured-threshold boundaries are testable. */
export async function runWorkerHealthProbe(
  redis: Pick<Redis, "connect" | "mget">,
  nowMs: number = Date.now(),
): Promise<WorkerHealthCheckResult> {
  const [heartbeatAt, lifecycleRaw, configuredStaleSeconds] = await withTimeout(
    async () => {
      await redis.connect();
      return redis.mget(
        workerHeartbeatRedisKey,
        workerLifecycleRedisKey,
        workerHeartbeatStaleSecondsRedisKey,
      );
    },
    4_000,
  );
  const lifecycle = lifecycleRaw
    ? (JSON.parse(lifecycleRaw) as { state?: string })
    : null;
  const heartbeat = evaluateWorkerHeartbeat({
    lastHeartbeatAt: heartbeatAt,
    nowMs,
    staleSeconds: resolveWorkerHeartbeatStaleSeconds(configuredStaleSeconds),
  });
  const ready = heartbeat.status === "ok" && lifecycle?.state === "ready";
  const lifecycleState = lifecycle?.state ?? null;
  return {
    ready,
    exitCode: ready ? 0 : 1,
    line: `worker_health=${ready ? "ok" : "fail"} lifecycle=${lifecycleState ?? "missing"} heartbeat_age_s=${heartbeat.heartbeatAgeSeconds ?? "none"}`,
    heartbeat,
    lifecycleState,
  };
}

async function main(): Promise<number> {
  const redis = createRedisClient(loadRedisConfiguration());
  try {
    const result = await runWorkerHealthProbe(redis);
    console.log(result.line);
    return result.exitCode;
  } catch (error) {
    console.log(`worker_health=fail reason=${(error as Error).message}`);
    return 1;
  } finally {
    redis.disconnect();
  }
}

if (require.main === module) {
  void main().then((code) => process.exit(code));
}
