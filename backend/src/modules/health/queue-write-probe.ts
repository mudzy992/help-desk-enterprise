import { Queue } from 'bullmq';
import type Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { integrationQueueName } from '../integration-queue/integration-queue.constants';
import { readinessDegradedReason } from './health-probes';
import { withReadinessRedisProbe } from './readiness-redis-probe';

/*
  W1.10 (`BA-xcut-12`): "can a job be added?" — the queue half of the finding.

  `PING` proves the connection. It does not prove that the process may write to the
  queue: a Redis ACL that allows reads and refuses `+set`, a read-only replica, a
  `maxmemory` node with `noeviction`, or a queue whose `prefix` no longer matches
  the worker's all look identical to `PING` and all break every scheduled job.

  The probe is one round trip in each direction on the queue the installation
  actually uses (`integration`, the durable job queue):

    1. `queue.add()` a probe job and take its id — `add` writes the job hash and
       pushes the id, so a successful return is a write that Redis accepted;
    2. `queue.getJob(id)` must find it — the read-back catches a proxy/namespace
       that drops the write between two connections;
    3. `queue.remove(id)` cleans up even when the read-back fails, so a broken stack
       does not accumulate probe jobs. A `remove` that fails is **not** a failure of
       the probe: the job is inert, carries no handler payload and expires with the
       queue's own retention.

  Name, payload and the reason code are a closed vocabulary: the job data is a
  nonce and a marker, never anything from a request or a setting.
*/
export const readinessQueueProbeName = '__readiness_probe__';
export const readinessQueueProbeTtlMs = 60_000;

export type ReadinessQueueProbeDependencies = {
  readonly add: (name: string, data: Record<string, unknown>) => Promise<{ readonly id?: string | null }>;
  readonly find: (id: string) => Promise<unknown>;
  readonly remove: (id: string) => Promise<unknown>;
};

/** The reason a probe failed, in the closed vocabulary the response may carry. */
export function queueProbeFailureReason(): string {
  return readinessDegradedReason.queue;
}

export async function probeQueueWrite(
  dependencies: ReadinessQueueProbeDependencies,
  createNonce: () => string = randomUUID,
): Promise<void> {
  const nonce = createNonce();
  const job = await dependencies.add(readinessQueueProbeName, {
    probe: readinessQueueProbeName,
    nonce,
  });
  const id = job.id;
  if (typeof id !== 'string' || id.length === 0) {
    throw new Error('queue accepted the probe job without an id');
  }
  try {
    const found = await dependencies.find(id);
    if (found === null || found === undefined) {
      throw new Error('queue lost the probe job between add and get');
    }
  } finally {
    /*
      Cleanup must not turn a successful probe into a failure, and must not hide the
      read-back error when there is one: the original error wins, the removal is best
      effort. `remove` rejects on some BullMQ versions when the job already ran, and
      a probe job has no processor, so that rejection is expected and swallowed here.
    */
    await dependencies.remove(id).catch(() => undefined);
  }
}

/**
 * Runs BullMQ readiness work on an owned Redis socket, never the application's
 * shared producer connection. Aborting the outer probe closes this socket and
 * rejects any in-flight add/get/remove command.
 */
export async function probeQueueWriteOnIsolatedRedis(input: {
  readonly source: Redis;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly queuePrefix?: string;
  readonly queueName?: string;
  /** Stable for this API process so a lost add acknowledgement cannot multiply jobs. */
  readonly probeJobId: string;
}): Promise<void> {
  await withReadinessRedisProbe(
    input.source,
    input.signal,
    input.timeoutMs,
    async (client) => {
      const queue = new Queue(input.queueName ?? integrationQueueName, {
        connection: client,
        prefix: input.queuePrefix ?? 'bull',
        skipVersionCheck: true,
        skipMetasUpdate: true,
      });
      queue.on('error', () => undefined);
      try {
        await queue.waitUntilReady();
        await probeQueueWrite(queueProbeDependencies(queue, input.probeJobId));
      } finally {
        await queue.close().catch(() => undefined);
      }
    },
    { keyPrefix: 'none' },
  );
}

/** Adapts a `bullmq` `Queue` to the probe shape used by the health controller. */
export function queueProbeDependencies(
  queue: Queue,
  stableJobId?: string,
): ReadinessQueueProbeDependencies {
  return {
    add: (name, data) =>
      queue.add(name, data, {
        // Reusing one process-local ID makes a late script/response-loss retry
        // idempotent. The probe job is still removed on every observed success.
        ...(stableJobId === undefined ? {} : { jobId: stableJobId }),
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: true,
        delay: 0,
      }) as ReturnType<ReadinessQueueProbeDependencies['add']>,
    find: (id) => queue.getJob(id),
    remove: (id) => queue.remove(id),
  };
}
