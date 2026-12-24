import { getQueueToken } from '@nestjs/bullmq';
import {
  Controller,
  Get,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { AddressInfo } from 'node:net';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
import { mountGlobalHttpRateLimitIngress } from '../../common/global-http-policy/global-http-rate-limit.bootstrap';
import { GlobalHttpRateLimitMiddleware } from '../../common/global-http-policy/global-http-rate-limit.middleware';
import { GlobalHttpRateLimiter } from '../../common/global-http-policy/global-http-rate-limit';
import { HttpRequestExceptionFilter } from '../../common/request-context/http-exception.filter';
import {
  defaultGlobalHttpRateLimitConfiguration,
  globalHttpRateLimitTokens,
} from '../../common/global-http-policy/global-http-rate-limit.configuration';
import { InstallSetupGuard } from '../install/install-setup.guard';
import { InstallSetupService } from '../install/install-setup.service';
import {
  integrationQueueName,
  workerHeartbeatRedisKey,
} from '../integration-queue/integration-queue.constants';
import {
  workerHeartbeatStaleSecondsRedisKey,
} from '../settings/worker-heartbeat-staleness';
import { WebsocketAdapterHealthService } from '../websocket/websocket-adapter-health.service';
import { ApiLifecycleService } from './api-lifecycle.service';
import { HealthController } from './health.controller';
import { mountHealthResponseCacheControl } from './health-response-cache-control';
import { probeQueueWriteOnIsolatedRedis } from './queue-write-probe';

jest.mock('./queue-write-probe', () => ({
  probeQueueWriteOnIsolatedRedis: jest.fn().mockResolvedValue(undefined),
}));

const fixedNowMs = Date.parse('2026-10-29T12:00:00.000Z');
const freshHeartbeat = new Date(fixedNowMs).toISOString();

type ReadinessTransaction = {
  readonly $executeRawUnsafe: (
    sql: string,
    ...values: unknown[]
  ) => Promise<unknown>;
  readonly $queryRawUnsafe: <T = unknown>(
    sql: string,
    ...values: unknown[]
  ) => Promise<T>;
};

@Controller('health')
class HealthResponseExceptionProbeController {
  @Get('test-error')
  fail(): never {
    throw new InternalServerErrorException('simulated health probe failure');
  }
}

async function startHealthApplication(
  setupState: 'incomplete' | 'database-unavailable' | 'complete',
  options: { readonly healthRequestLimit?: number } = {},
): Promise<{
  readonly application: INestApplication;
  readonly baseUrl: string;
  readonly lifecycle: ApiLifecycleService;
  readonly readCompletedAt: jest.Mock;
  readonly prisma: {
    readonly $transaction: jest.Mock;
    readonly $queryRawUnsafe: jest.Mock;
  };
  readonly redisClient: {
    readonly ping: jest.Mock;
    readonly mget: jest.Mock;
  };
}> {
  const databaseUnavailable = Object.assign(
    new Error('connection refused at db.internal'),
    { code: 'P1001' },
  );
  const readCompletedAt = jest.fn(() => {
    if (setupState === 'incomplete') return Promise.resolve('');
    if (setupState === 'complete') {
      return Promise.resolve('2026-10-29T00:00:00.000Z');
    }
    return Promise.reject(databaseUnavailable);
  });
  const runTransaction = async (
    work: (transaction: ReadinessTransaction) => Promise<unknown>,
  ): Promise<unknown> => {
    if (setupState === 'database-unavailable') throw databaseUnavailable;

    let writeProbeValue: unknown;
    const transaction: ReadinessTransaction = {
      $executeRawUnsafe: async (_sql, ...values) => {
        const serializedValue = values[2];
        if (typeof serializedValue === 'string') {
          writeProbeValue = JSON.parse(serializedValue) as unknown;
        }
      },
      $queryRawUnsafe: async <T = unknown>(sql: string): Promise<T> => {
        if (sql === 'SELECT set_config($1, $2, true)' || sql === 'SELECT 1') {
          return [] as T;
        }
        if (sql.includes('FROM "AppSetting"')) {
          return [{ value: writeProbeValue }] as T;
        }
        return [{ compatible: true }] as T;
      },
    };
    return work(transaction);
  };
  const prisma = {
    $transaction: jest.fn(runTransaction),
    $queryRawUnsafe: jest.fn().mockRejectedValue(databaseUnavailable),
  };
  const redisClient = {
    on: jest.fn(),
    connect: jest.fn().mockResolvedValue(undefined),
    ping: jest.fn().mockResolvedValue('PONG'),
    mget: jest.fn().mockResolvedValue([freshHeartbeat, '120']),
    disconnect: jest.fn(),
  };
  const sharedRedis = {
    options: { keyPrefix: 'helpdesk:' },
    duplicate: jest.fn(() => redisClient),
  };
  const moduleRef = await Test.createTestingModule({
    controllers: [HealthController, HealthResponseExceptionProbeController],
    providers: [
      ApiLifecycleService,
      { provide: APP_FILTER, useClass: HttpRequestExceptionFilter },
      { provide: PrismaService, useValue: prisma },
      { provide: RedisService, useValue: { getClient: () => sharedRedis } },
      {
        provide: WebsocketAdapterHealthService,
        useValue: { isReady: () => true },
      },
      {
        provide: getQueueToken(integrationQueueName),
        useValue: { opts: { prefix: 'bull' } },
      },
      {
        provide: InstallSetupService,
        useValue: { readCompletedAt },
      },
      InstallSetupGuard,
      // Match production: GlobalHttpPolicyModule registers the existing setup guard
      // as Nest's global APP_GUARD before requests are dispatched to controllers.
      { provide: APP_GUARD, useExisting: InstallSetupGuard },
      ...(options.healthRequestLimit === undefined
        ? []
        : [
            {
              provide: globalHttpRateLimitTokens.configuration,
              useValue: {
                ...defaultGlobalHttpRateLimitConfiguration,
                requestsPerWindow: 100,
                healthRequestsPerWindow: options.healthRequestLimit,
                keySecret: Buffer.from('health-setup-ingress-test-key'),
              },
            },
            GlobalHttpRateLimiter,
            GlobalHttpRateLimitMiddleware,
          ]),
    ],
  }).compile();
  const application = moduleRef.createNestApplication({
    logger: false,
    bodyParser: false,
  });
  mountHealthResponseCacheControl(application);
  if (options.healthRequestLimit !== undefined) {
    mountGlobalHttpRateLimitIngress(
      application,
      application.get(GlobalHttpRateLimitMiddleware),
    );
  }
  const lifecycle = application.get(ApiLifecycleService);
  await application.listen(0, '127.0.0.1');

  const address = application.getHttpServer().address() as AddressInfo | null;
  if (address === null || typeof address === 'string') {
    await application.close();
    throw new Error('expected a TCP listen address');
  }

  return {
    application,
    baseUrl: `http://127.0.0.1:${address.port}`,
    lifecycle,
    readCompletedAt,
    prisma,
    redisClient,
  };
}

describe('health routes and the install setup gate', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it.each([
    ['incomplete setup', 'incomplete'],
    ['setup database outage', 'database-unavailable'],
  ] as const)(
    'starts and serves all health routes during %s without consulting setup state',
    async (_description, setupState) => {
      jest.spyOn(Date, 'now').mockReturnValue(fixedNowMs);
      const {
        application,
        baseUrl,
        lifecycle,
        readCompletedAt,
        prisma,
        redisClient,
      } = await startHealthApplication(setupState);
      lifecycle.markReady();

      try {
        const livenessResponse = await fetch(`${baseUrl}/health`);
        const liveness = await livenessResponse.json();
        expect(livenessResponse.status).toBe(200);
        expect(livenessResponse.headers.get('cache-control')).toBe('no-store');
        expect(liveness).toMatchObject({ status: 'ok' });

        const readinessResponse = await fetch(`${baseUrl}/health/ready`);
        const readiness = await readinessResponse.json();
        if (setupState === 'database-unavailable') {
          // This 503 is the readiness probe's own database result, not a setup-gate
          // response (SETUP_REQUIRED / SETUP_DATABASE_UNAVAILABLE).
          expect(readinessResponse.status).toBe(503);
          expect(readinessResponse.headers.get('cache-control')).toBe('no-store');
          expect(readiness).toMatchObject({
            status: 'fail',
            lifecycle: 'ready',
            checks: { database: 'fail', redis: 'ok', lifecycle: 'ok' },
          });
        } else {
          expect(readinessResponse.status).toBe(200);
          expect(readinessResponse.headers.get('cache-control')).toBe('no-store');
          expect(readiness).toMatchObject({
            status: 'ok',
            lifecycle: 'ready',
            checks: { database: 'ok', redis: 'ok', lifecycle: 'ok' },
          });
        }
        expect(JSON.stringify(readiness)).not.toMatch(
          /SETUP_REQUIRED|SETUP_DATABASE_UNAVAILABLE|db\.internal/u,
        );

        const workerResponse = await fetch(`${baseUrl}/health/worker`);
        const worker = await workerResponse.json();
        expect(workerResponse.status).toBe(200);
        expect(workerResponse.headers.get('cache-control')).toBe('no-store');
        expect(worker).toEqual({ status: 'ok' });

        expect(readCompletedAt).not.toHaveBeenCalled();
        expect(prisma.$transaction).toHaveBeenCalledTimes(
          setupState === 'database-unavailable' ? 1 : 3,
        );
        expect(redisClient.ping).toHaveBeenCalledTimes(1);
        expect(redisClient.mget).toHaveBeenCalledWith(
          workerHeartbeatRedisKey,
          workerHeartbeatStaleSecondsRedisKey,
        );
        expect(probeQueueWriteOnIsolatedRedis).toHaveBeenCalledTimes(1);
      } finally {
        await application.close();
      }
    },
  );

  it.each([
    { category: 'missing', heartbeatAt: null, reason: 'heartbeat_missing' },
    {
      category: 'stale',
      heartbeatAt: new Date(fixedNowMs - 120_001).toISOString(),
      reason: 'heartbeat_stale',
    },
    {
      category: 'invalid',
      heartbeatAt: 'private-raw-redis-value',
      reason: 'heartbeat_invalid',
    },
  ])(
    'returns a minimal HTTP failure when the heartbeat is $category',
    async ({ heartbeatAt, reason }) => {
      jest.spyOn(Date, 'now').mockReturnValue(fixedNowMs);
      const { application, baseUrl, redisClient } =
        await startHealthApplication('incomplete');
      redisClient.mget.mockResolvedValue([heartbeatAt, '120']);

      try {
        const response = await fetch(`${baseUrl}/health/worker`);
        const body = await response.json();
        expect(response.status).toBe(503);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(body).toEqual({ status: 'fail', reason });
        expect(JSON.stringify(body)).not.toMatch(
          /heartbeatAgeSeconds|lastHeartbeatAt|private-raw-redis-value/u,
        );
      } finally {
        await application.close();
      }
    },
  );

  it('short-circuits the Nest setup guard after the anonymous health budget is exhausted', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(fixedNowMs);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const setupGuard = jest.spyOn(InstallSetupGuard.prototype, 'canActivate');
    const { application, baseUrl, readCompletedAt } = await startHealthApplication(
      'incomplete',
      { healthRequestLimit: 1 },
    );

    try {
      const allowed = await fetch(`${baseUrl}/health`);
      const limited = await fetch(`${baseUrl}/health/ready`);

      expect(allowed.status).toBe(200);
      expect(allowed.headers.get('cache-control')).toBe('no-store');
      expect(limited.status).toBe(429);
      expect(limited.headers.get('cache-control')).toBe('no-store');
      await expect(limited.json()).resolves.toMatchObject({
        code: 'GLOBAL_HTTP_RATE_LIMITED',
      });
      expect(setupGuard).toHaveBeenCalledTimes(1);
      expect(readCompletedAt).not.toHaveBeenCalled();
    } finally {
      await application.close();
    }
  });

  it('sets no-store on health ingress errors, unknown routes, and thrown controller errors', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { application, baseUrl } = await startHealthApplication('complete', {
      healthRequestLimit: 10,
    });

    try {
      const targetResponse = await fetch(`${baseUrl}/health/e2e-target`);
      const methodRejected = await fetch(`${baseUrl}/health`, { method: 'POST' });
      const preflight = await fetch(`${baseUrl}/health/ready`, {
        method: 'OPTIONS',
        headers: { 'Access-Control-Request-Method': 'GET' },
      });
      const unknownRoute = await fetch(`${baseUrl}/health/not-a-route`);
      const thrownError = await fetch(`${baseUrl}/health/test-error`);

      expect([200, 404]).toContain(targetResponse.status);
      expect(targetResponse.headers.get('cache-control')).toBe('no-store');
      expect(methodRejected.status).toBe(405);
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('cache-control')).toBe('no-store');
      expect(unknownRoute.status).toBe(404);
      expect(thrownError.status).toBe(500);
      for (const response of [methodRejected, unknownRoute, thrownError]) {
        expect(response.headers.get('cache-control')).toBe('no-store');
      }
    } finally {
      await application.close();
    }
  });

  it('sets no-store when the worker health probe returns an unavailable result', async () => {
    const { application, baseUrl, redisClient } =
      await startHealthApplication('incomplete');
    redisClient.mget.mockRejectedValue(
      new Error('connect ECONNREFUSED redis.internal:6379'),
    );

    try {
      const response = await fetch(`${baseUrl}/health/worker`);
      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = await response.json();
      expect(body).toEqual({ status: 'fail', reason: 'redis_unavailable' });
      expect(JSON.stringify(body)).not.toMatch(
        /redis\.internal|heartbeatAgeSeconds|lastHeartbeatAt/u,
      );
    } finally {
      await application.close();
    }
  });

  it('keeps liveness up while readiness tracks startup, ready, and drain states', async () => {
    const { application, baseUrl, lifecycle, prisma, redisClient } =
      await startHealthApplication('incomplete');

    try {
      const startingLiveness = await fetch(`${baseUrl}/health`);
      expect(startingLiveness.status).toBe(200);
      expect(startingLiveness.headers.get('cache-control')).toBe('no-store');

      const startingResponse = await fetch(`${baseUrl}/health/ready`);
      const starting = await startingResponse.json();
      expect(startingResponse.status).toBe(503);
      expect(startingResponse.headers.get('cache-control')).toBe('no-store');
      expect(starting).toMatchObject({
        status: 'fail',
        lifecycle: 'starting',
        checks: {
          database: 'not_checked',
          redis: 'not_checked',
          lifecycle: 'fail',
        },
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(redisClient.ping).not.toHaveBeenCalled();

      lifecycle.markReady();
      const readyResponse = await fetch(`${baseUrl}/health/ready`);
      const ready = await readyResponse.json();
      expect(readyResponse.status).toBe(200);
      expect(readyResponse.headers.get('cache-control')).toBe('no-store');
      expect(ready).toMatchObject({
        status: 'ok',
        lifecycle: 'ready',
        checks: { lifecycle: 'ok' },
      });
      const transactionsBeforeDrain = prisma.$transaction.mock.calls.length;
      const redisPingsBeforeDrain = redisClient.ping.mock.calls.length;

      lifecycle.beginDrain();
      const drainingResponse = await fetch(`${baseUrl}/health/ready`);
      const draining = await drainingResponse.json();
      expect(drainingResponse.status).toBe(503);
      expect(drainingResponse.headers.get('cache-control')).toBe('no-store');
      expect(draining).toMatchObject({
        status: 'fail',
        lifecycle: 'draining',
        checks: {
          database: 'not_checked',
          redis: 'not_checked',
          lifecycle: 'fail',
        },
      });
      expect(prisma.$transaction).toHaveBeenCalledTimes(transactionsBeforeDrain);
      expect(redisClient.ping).toHaveBeenCalledTimes(redisPingsBeforeDrain);

      const drainingLiveness = await fetch(`${baseUrl}/health`);
      expect(drainingLiveness.status).toBe(200);
      expect(drainingLiveness.headers.get('cache-control')).toBe('no-store');
    } finally {
      await application.close();
    }
  });

  it('enters the draining state before Nest closes the HTTP server', async () => {
    const { application, lifecycle } = await startHealthApplication('incomplete');
    lifecycle.markReady();
    expect(lifecycle.getState()).toBe('ready');
    let stateWhenServerCloses: string | undefined;
    application.getHttpServer().once('close', () => {
      stateWhenServerCloses = lifecycle.getState();
    });

    await application.close();

    expect(stateWhenServerCloses).toBe('draining');
  });
});
