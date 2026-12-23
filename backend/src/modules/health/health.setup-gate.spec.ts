import { getQueueToken } from '@nestjs/bullmq';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { AddressInfo } from 'node:net';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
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
import { HealthController } from './health.controller';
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

async function startHealthApplication(
  setupState: 'incomplete' | 'database-unavailable',
): Promise<{
  readonly application: INestApplication;
  readonly baseUrl: string;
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
    controllers: [HealthController],
    providers: [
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
    ],
  }).compile();
  const application = moduleRef.createNestApplication({ logger: false });
  await application.listen(0, '127.0.0.1');

  const address = application.getHttpServer().address() as AddressInfo | null;
  if (address === null || typeof address === 'string') {
    await application.close();
    throw new Error('expected a TCP listen address');
  }

  return {
    application,
    baseUrl: `http://127.0.0.1:${address.port}`,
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
        readCompletedAt,
        prisma,
        redisClient,
      } = await startHealthApplication(setupState);

      try {
        const livenessResponse = await fetch(`${baseUrl}/health`);
        const liveness = await livenessResponse.json();
        expect(livenessResponse.status).toBe(200);
        expect(liveness).toMatchObject({ status: 'ok' });

        const readinessResponse = await fetch(`${baseUrl}/health/ready`);
        const readiness = await readinessResponse.json();
        if (setupState === 'database-unavailable') {
          // This 503 is the readiness probe's own database result, not a setup-gate
          // response (SETUP_REQUIRED / SETUP_DATABASE_UNAVAILABLE).
          expect(readinessResponse.status).toBe(503);
          expect(readiness).toMatchObject({
            status: 'fail',
            checks: { database: 'fail', redis: 'ok' },
          });
        } else {
          expect(readinessResponse.status).toBe(200);
          expect(readiness).toMatchObject({
            status: 'ok',
            checks: { database: 'ok', redis: 'ok' },
          });
        }
        expect(JSON.stringify(readiness)).not.toMatch(
          /SETUP_REQUIRED|SETUP_DATABASE_UNAVAILABLE|db\.internal/u,
        );

        const workerResponse = await fetch(`${baseUrl}/health/worker`);
        const worker = await workerResponse.json();
        expect(workerResponse.status).toBe(200);
        expect(worker).toEqual({ status: 'ok', heartbeatAgeSeconds: 0 });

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
});
