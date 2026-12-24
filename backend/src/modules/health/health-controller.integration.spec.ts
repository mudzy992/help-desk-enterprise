import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import { Queue } from 'bullmq';
import { Pool } from 'pg';
import type Redis from 'ioredis';
import type { AddressInfo } from 'node:net';
import { PrismaClient } from '../../generated/prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { createRedisClient } from '../../common/redis/create-redis-client';
import { loadRedisConfiguration } from '../../common/redis/load-redis-configuration';
import { RedisService } from '../../common/redis/redis.service';
import { ApiLifecycleService } from './api-lifecycle.service';
import { HealthController } from './health.controller';
import { readinessWriteProbeKeyPrefix, withTimeout } from './health-probes';
import { withReadinessRedisProbe } from './readiness-redis-probe';
import { integrationQueueName, workerHeartbeatRedisKey } from '../integration-queue/integration-queue.constants';
import { workerHeartbeatStaleSecondsRedisKey } from '../settings/worker-heartbeat-staleness';
import { WebsocketAdapterHealthService } from '../websocket/websocket-adapter-health.service';

const databaseUrl = process.env.PRIVACY_IT_DATABASE_URL?.trim();
const redisAvailable = Boolean(process.env.REDIS_HOST?.trim());
const describeIfIntegrationDependencies = databaseUrl && redisAvailable ? describe : describe.skip;
const databasePoolMaximum = 4;
const blockedRedisCancellations = 3;

type HealthHttpApplication = {
  readonly application: INestApplication;
  readonly baseUrl: string;
  readonly lifecycle: ApiLifecycleService;
  readonly queuePrefix: string;
};

type ReadinessHttpBody = {
  readonly status: 'ok' | 'degraded' | 'fail';
  readonly lifecycle: 'starting' | 'ready' | 'draining';
  readonly checks: Readonly<Record<string, string>>;
  readonly degradedReasons: readonly string[];
};

type PgActivitySnapshot = {
  readonly sessions: number;
  readonly active: number;
  readonly idleInTransaction: number;
};

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function appQueuePrefix(label: string): string {
  return `bull:health-w910-${runSuffix}-${label}-${randomUUID().replace(/-/gu, '').slice(0, 8)}`;
}

let runSuffix = 'not-initialized';
let appName = 'health_w910_not_initialized';
let databasePool: Pool | undefined;
let observerPool: Pool | undefined;
let prisma: PrismaClient | undefined;
let redis: Redis | undefined;
let baselineProbeRows = 0;
const applications = new Set<HealthHttpApplication>();

function database(): PrismaClient {
  if (prisma === undefined) throw new Error('PostgreSQL integration client is not initialized');
  return prisma;
}

function redisClient(): Redis {
  if (redis === undefined) throw new Error('Redis integration client is not initialized');
  return redis;
}

function pool(): Pool {
  if (databasePool === undefined) throw new Error('PostgreSQL integration pool is not initialized');
  return databasePool;
}

function observer(): Pool {
  if (observerPool === undefined) throw new Error('PostgreSQL observer is not initialized');
  return observerPool;
}

async function startHealthApplication(queuePrefix: string): Promise<HealthHttpApplication> {
  const moduleRef = await Test.createTestingModule({
    controllers: [HealthController],
    providers: [
      ApiLifecycleService,
      { provide: PrismaService, useValue: database() },
      { provide: RedisService, useValue: { getClient: () => redisClient() } },
      { provide: WebsocketAdapterHealthService, useValue: { isReady: () => true } },
      { provide: getQueueToken(integrationQueueName), useValue: { opts: { prefix: queuePrefix } } },
    ],
  }).compile();
  const application = moduleRef.createNestApplication({ logger: false, bodyParser: false });
  try {
    await application.listen(0, '127.0.0.1');
    const address = application.getHttpServer().address() as AddressInfo | null;
    if (address === null || typeof address === 'string') throw new Error('expected an HTTP TCP listen address');
    const result: HealthHttpApplication = {
      application,
      baseUrl: `http://127.0.0.1:${address.port}`,
      lifecycle: application.get(ApiLifecycleService),
      queuePrefix,
    };
    applications.add(result);
    return result;
  } catch (error) {
    await application.close().catch(() => undefined);
    throw error;
  }
}

async function closeHealthApplication(application: HealthHttpApplication): Promise<void> {
  if (!applications.delete(application)) return;
  await application.application.close();
}

async function closeHealthApplications(): Promise<void> {
  for (const application of [...applications]) await closeHealthApplication(application);
}

async function getJson<T>(url: string): Promise<{ readonly status: number; readonly body: T; readonly elapsedMs: number }> {
  const startedAt = Date.now();
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  const body = await response.json() as T;
  return { status: response.status, body, elapsedMs: Date.now() - startedAt };
}

async function appSettingProbeRowCount(): Promise<number> {
  return database().appSetting.count({ where: { key: { startsWith: readinessWriteProbeKeyPrefix } } });
}

async function queueClientCount(): Promise<number> {
  const raw = await redisClient().call('CLIENT', 'LIST');
  return String(raw).split(/\r?\n/u).filter((line) => line.length > 0).length;
}

async function waitForRedisClientCount(expected: number, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let current = -1;
  do {
    current = await queueClientCount();
    if (current === expected) return;
    await sleep(25);
  } while (Date.now() < deadline);
  throw new Error(`health probes left Redis client connections open (expected ${expected}, found ${current})`);
}

async function verifyQueueIsEmptyAndRemove(queuePrefix: string): Promise<void> {
  const verificationClient = redisClient().duplicate({
    keyPrefix: undefined,
    connectTimeout: 2_000,
    commandTimeout: 2_000,
    maxRetriesPerRequest: 0,
  });
  verificationClient.on('error', () => undefined);
  const queue = new Queue(integrationQueueName, {
    connection: verificationClient,
    prefix: queuePrefix,
    skipVersionCheck: true,
    skipMetasUpdate: true,
  });
  queue.on('error', () => undefined);
  try {
    await queue.waitUntilReady();
    const counts = await queue.getJobCounts('wait', 'active', 'delayed', 'completed', 'failed', 'waiting-children');
    const remainingJobs = Object.values(counts).reduce<number>((total, count) => total + Number(count), 0);
    expect(remainingJobs).toBe(0);
  } finally {
    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close().catch(() => undefined);
    verificationClient.disconnect();
  }
}

async function readAppPoolActivity(): Promise<PgActivitySnapshot> {
  const result = await observer().query<PgActivitySnapshot>(
    `SELECT
       count(*)::integer AS sessions,
       count(*) FILTER (WHERE state = 'active')::integer AS active,
       count(*) FILTER (WHERE state = 'idle in transaction')::integer AS "idleInTransaction"
     FROM pg_stat_activity
     WHERE application_name = $1`,
    [appName],
  );
  return result.rows[0] ?? { sessions: 0, active: 0, idleInTransaction: 0 };
}

async function waitForPostgresWorkToSettle(timeoutMs = 5_000): Promise<PgActivitySnapshot> {
  const deadline = Date.now() + timeoutMs;
  let snapshot: PgActivitySnapshot = { sessions: 0, active: 0, idleInTransaction: 0 };
  do {
    snapshot = await readAppPoolActivity();
    if (snapshot.active === 0 && snapshot.idleInTransaction === 0 && pool().waitingCount === 0) return snapshot;
    await sleep(25);
  } while (Date.now() < deadline);
  throw new Error('health readiness left a PostgreSQL query, transaction, or pool waiter active');
}

async function waitForBlockedRedisClient(clientName: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  do {
    const raw = String(await redisClient().call('CLIENT', 'LIST'));
    const row = raw.split(/\r?\n/u).find((line) => line.split(' ').includes(`name=${clientName}`));
    const flags = row === undefined ? '' : /(?:^|\s)flags=([^\s]+)/u.exec(row)?.[1] ?? '';
    if (flags.includes('b')) return true;
    await sleep(20);
  } while (Date.now() < deadline);
  return false;
}

async function waitForNamedRedisClientToClose(clientName: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  do {
    const raw = String(await redisClient().call('CLIENT', 'LIST'));
    const found = raw.split(/\r?\n/u).some((line) => line.split(' ').includes(`name=${clientName}`));
    if (!found) return;
    await sleep(20);
  } while (Date.now() < deadline);
  throw new Error('cancelled readiness probe left its Redis client connected');
}

async function waitForRedisCommandToSettle(isSettled: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!isSettled() && Date.now() < deadline) await sleep(20);
  if (!isSettled()) throw new Error('cancelled readiness probe left its Redis command unsettled');
}

describeIfIntegrationDependencies('health controller delivery, cancellation, and resource-leak acceptance (W9.10 / BA-health-10)', () => {
  jest.setTimeout(30_000);

  beforeAll(async () => {
    runSuffix = randomUUID().replace(/-/gu, '');
    appName = `health_w910_${runSuffix}`;
    const applicationUrl = new URL(databaseUrl!);
    applicationUrl.searchParams.set('application_name', appName);
    databasePool = new Pool({
      connectionString: applicationUrl.toString(),
      max: databasePoolMaximum,
      connectionTimeoutMillis: 3_000,
    });
    prisma = new PrismaClient({ adapter: new PrismaPg(databasePool) });
    // One observer connection stays checked out holding the ACCESS EXCLUSIVE lock;
    // reserve a second slot for pg_stat_activity leak assertions while it is held.
    observerPool = new Pool({ connectionString: databaseUrl!, max: 2, connectionTimeoutMillis: 3_000 });

    const redisKeyPrefix = `health:w910:${runSuffix}:`;
    const queuePrefix = `bull:health-w910-${runSuffix}`;
    redis = createRedisClient(loadRedisConfiguration({
      ...process.env,
      REDIS_KEY_PREFIX: redisKeyPrefix,
      QUEUE_PREFIX: queuePrefix,
    }));
    redis.on('error', () => undefined);
    await Promise.all([database().$connect(), redisClient().ping()]);
    baselineProbeRows = await appSettingProbeRowCount();
  });

  afterEach(async () => {
    await closeHealthApplications();
    if (redis !== undefined) {
      await redis.del(workerHeartbeatRedisKey, workerHeartbeatStaleSecondsRedisKey).catch(() => undefined);
    }
  });

  afterAll(async () => {
    await closeHealthApplications();
    if (redis !== undefined) {
      await redis.del(workerHeartbeatRedisKey, workerHeartbeatStaleSecondsRedisKey).catch(() => undefined);
      redis.disconnect();
    }
    if (prisma !== undefined) await prisma.$disconnect().catch(() => undefined);
    if (databasePool !== undefined) await databasePool.end().catch(() => undefined);
    if (observerPool !== undefined) {
      try {
        const result = await observerPool.query<{ readonly sessions: number }>(
          'SELECT count(*)::integer AS sessions FROM pg_stat_activity WHERE application_name = $1',
          [appName],
        );
        expect(result.rows[0]?.sessions ?? 0).toBe(0);
      } finally {
        await observerPool.end().catch(() => undefined);
      }
    }
  });

  it('delivers liveness, readiness, worker, and startup/drain states over real HTTP with PostgreSQL and Redis', async () => {
    const queuePrefix = appQueuePrefix('delivery');
    const initialRedisClients = await queueClientCount();
    await redisClient().set(workerHeartbeatRedisKey, new Date().toISOString());
    await redisClient().set(workerHeartbeatStaleSecondsRedisKey, '120');
    const application = await startHealthApplication(queuePrefix);

    try {
      const starting = await getJson<ReadinessHttpBody>(`${application.baseUrl}/health/ready`);
      expect(starting.status).toBe(503);
      expect(starting.body).toMatchObject({
        status: 'fail',
        lifecycle: 'starting',
        checks: { database: 'not_checked', redis: 'not_checked', lifecycle: 'fail' },
      });

      application.lifecycle.markReady();
      const liveness = await getJson<{ readonly status: string; readonly commit: string | null; readonly startedAt: string }>(
        `${application.baseUrl}/health`,
      );
      expect(liveness.status).toBe(200);
      expect(liveness.body).toMatchObject({ status: 'ok' });
      expect(liveness.body.startedAt).toEqual(expect.any(String));

      const readiness = await getJson<ReadinessHttpBody>(`${application.baseUrl}/health/ready`);
      expect(readiness.status).toBe(200);
      expect(readiness.body).toMatchObject({
        status: 'ok',
        lifecycle: 'ready',
        degradedReasons: [],
        checks: {
          database: 'ok',
          schema: 'ok',
          databaseWrite: 'ok',
          redis: 'ok',
          queue: 'ok',
          auditAnchor: 'ok',
          websocketAdapter: 'ok',
          lifecycle: 'ok',
        },
      });

      const worker = await getJson<{ readonly status: string; readonly heartbeatAgeSeconds: number | null }>(
        `${application.baseUrl}/health/worker`,
      );
      expect(worker.status).toBe(200);
      expect(worker.body).toMatchObject({ status: 'ok', heartbeatAgeSeconds: expect.any(Number) });

      application.lifecycle.beginDrain();
      const draining = await getJson<ReadinessHttpBody>(`${application.baseUrl}/health/ready`);
      expect(draining.status).toBe(503);
      expect(draining.body).toMatchObject({
        status: 'fail',
        lifecycle: 'draining',
        checks: { database: 'not_checked', redis: 'not_checked', lifecycle: 'fail' },
      });
      expect((await getJson(`${application.baseUrl}/health`)).status).toBe(200);

      await expect(appSettingProbeRowCount()).resolves.toBe(baselineProbeRows);
      await verifyQueueIsEmptyAndRemove(queuePrefix);
      const settledActivity = await waitForPostgresWorkToSettle();
      expect(settledActivity.sessions).toBeLessThanOrEqual(databasePoolMaximum);
      await waitForRedisClientCount(initialRedisClients);
    } finally {
      await closeHealthApplication(application);
      await verifyQueueIsEmptyAndRemove(queuePrefix);
    }
  });

  it('cancels locked AppSetting writes through the HTTP controller, delivers degraded status, and recovers without leaked transactions', async () => {
    const initialRedisClients = await queueClientCount();
    const lockClient = await observer().connect();
    const queuePrefixes: string[] = [];
    let lockHeld = false;
    try {
      await lockClient.query('BEGIN');
      await lockClient.query('LOCK TABLE public."AppSetting" IN ACCESS EXCLUSIVE MODE');
      lockHeld = true;

      const healthApps: HealthHttpApplication[] = [];
      for (let index = 0; index < blockedRedisCancellations; index += 1) {
        const queuePrefix = appQueuePrefix(`cancel-${index}`);
        queuePrefixes.push(queuePrefix);
        const application = await startHealthApplication(queuePrefix);
        application.lifecycle.markReady();
        healthApps.push(application);
      }

      const results = await Promise.all(healthApps.map((application) =>
        getJson<ReadinessHttpBody>(`${application.baseUrl}/health/ready`),
      ));
      for (const result of results) {
        expect(result.status).toBe(200);
        expect(result.elapsedMs).toBeLessThan(6_000);
        expect(result.body).toMatchObject({
          status: 'degraded',
          lifecycle: 'ready',
          degradedReasons: ['database_write'],
          checks: {
            database: 'ok',
            schema: 'ok',
            databaseWrite: 'fail',
            redis: 'ok',
            queue: 'ok',
            lifecycle: 'ok',
          },
        });
        expect(JSON.stringify(result.body)).not.toMatch(/AppSetting|statement_timeout|lock timeout|postgres/iu);
      }

      const settledActivity = await waitForPostgresWorkToSettle();
      expect(settledActivity.active).toBe(0);
      expect(settledActivity.idleInTransaction).toBe(0);
      expect(settledActivity.sessions).toBeLessThanOrEqual(databasePoolMaximum);
      expect(pool().waitingCount).toBe(0);

      await lockClient.query('ROLLBACK');
      lockHeld = false;
      const recoveryPrefix = appQueuePrefix('recovery');
      queuePrefixes.push(recoveryPrefix);
      const recoveryApplication = await startHealthApplication(recoveryPrefix);
      recoveryApplication.lifecycle.markReady();
      const recovered = await getJson<ReadinessHttpBody>(`${recoveryApplication.baseUrl}/health/ready`);
      expect(recovered.status).toBe(200);
      expect(recovered.body).toMatchObject({
        status: 'ok',
        lifecycle: 'ready',
        degradedReasons: [],
        checks: { database: 'ok', schema: 'ok', databaseWrite: 'ok', redis: 'ok', queue: 'ok', lifecycle: 'ok' },
      });
      await expect(appSettingProbeRowCount()).resolves.toBe(baselineProbeRows);

      for (const queuePrefix of queuePrefixes) await verifyQueueIsEmptyAndRemove(queuePrefix);
      const finalActivity = await waitForPostgresWorkToSettle();
      expect(finalActivity.active).toBe(0);
      expect(finalActivity.idleInTransaction).toBe(0);
      expect(pool().waitingCount).toBe(0);
    } finally {
      if (lockHeld) await lockClient.query('ROLLBACK').catch(() => undefined);
      lockClient.release();
      for (const queuePrefix of queuePrefixes) await verifyQueueIsEmptyAndRemove(queuePrefix).catch(() => undefined);
      await closeHealthApplications();
      await waitForRedisClientCount(initialRedisClients);
    }
  });

  it('repeated real Redis command cancellation closes every owned socket and permits a fresh probe', async () => {
    const initialRedisClients = await queueClientCount();
    const timeoutMs = 2_000;

    for (let index = 0; index < blockedRedisCancellations; index += 1) {
      const clientName = `health-w910-${runSuffix}-${index}`;
      const blockKey = `cancelled:${randomUUID()}`;
      let ownedClient: Redis | undefined;
      let workSettled = false;
      let announceStarted: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        announceStarted = resolve;
      });
      const operation = withTimeout((signal) =>
        withReadinessRedisProbe(redisClient(), signal, timeoutMs, async (client) => {
          ownedClient = client;
          try {
            await client.call('CLIENT', 'SETNAME', clientName);
            const blockingCommand = client.blpop(blockKey, 0);
            announceStarted?.();
            return await blockingCommand;
          } finally {
            workSettled = true;
          }
        }), timeoutMs,
      );
      const outcome = operation.then(
        () => ({ resolved: true as const }),
        (error: unknown) => ({ resolved: false as const, error }),
      );

      const startOrSettle = await Promise.race([
        started.then(() => 'started' as const),
        outcome.then(() => 'settled' as const),
      ]);
      const commandWasBlocking = startOrSettle === 'started'
        ? await waitForBlockedRedisClient(clientName, timeoutMs - 250)
        : false;
      const result = await outcome;
      expect(result.resolved).toBe(false);
      if (!result.resolved) expect(result.error).toMatchObject({ message: `timeout after ${timeoutMs} ms` });
      expect(commandWasBlocking).toBe(true);
      expect(ownedClient).toBeDefined();
      await waitForNamedRedisClientToClose(clientName);
      await waitForRedisCommandToSettle(() => workSettled);
      expect(['close', 'end']).toContain(ownedClient?.status);
      expect(workSettled).toBe(true);
      await expect(redisClient().ping()).resolves.toBe('PONG');
    }

    await waitForRedisClientCount(initialRedisClients);
  });
});
