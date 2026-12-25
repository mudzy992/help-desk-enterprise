import { ExecutionContext } from '@nestjs/common';
import { InstallSetupGuard } from '../install/install-setup.guard';
import { InstallSetupService } from '../install/install-setup.service';
import { workerHeartbeatRedisKey } from '../integration-queue/integration-queue.constants';
import { workerHeartbeatStaleSecondsRedisKey } from '../settings/worker-heartbeat-staleness';
import { ApiLifecycleService } from './api-lifecycle.service';
import { HealthController } from './health.controller';
import { workerHeartbeatFutureSkewToleranceMs } from './health-probes';
import {
  HealthProbeTelemetry,
  healthProbeTelemetryLogContext,
} from './health-probe-telemetry';

function setupGateContext(method: string, path: string): ExecutionContext {
  return {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => ({ method, path }) }),
  } as unknown as ExecutionContext;
}

function controllerWith(
  heartbeatAt: string | null,
  configuredStaleSeconds: string | null,
) {
  const ownedRedis = {
    on: jest.fn(),
    connect: jest.fn().mockResolvedValue(undefined),
    mget: jest.fn().mockResolvedValue([heartbeatAt, configuredStaleSeconds]),
    disconnect: jest.fn(),
  };
  const sharedRedis = {
    options: { keyPrefix: 'helpdesk:' },
    duplicate: jest.fn(() => ownedRedis),
  };
  const databaseUnavailable = Object.assign(
    new Error('connection refused at db.internal'),
    { code: 'P1001' },
  );
  const prisma = {
    $queryRawUnsafe: jest.fn().mockRejectedValue(databaseUnavailable),
    $transaction: jest.fn().mockRejectedValue(databaseUnavailable),
  };
  const telemetryLogger = { log: jest.fn(), warn: jest.fn(), debug: jest.fn() };
  const telemetry = new HealthProbeTelemetry({ logger: telemetryLogger, monotonicNow: () => 0 });
  const controller = new HealthController(
    prisma as never,
    { getClient: () => sharedRedis } as never,
    { isReady: () => true } as never,
    new ApiLifecycleService(),
    { opts: { prefix: 'bull' } } as never,
    telemetry,
  );
  const response = { status: jest.fn() };
  return { controller, response, ownedRedis, prisma, telemetry, telemetryLogger };
}

describe('HealthController worker heartbeat', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    { threshold: '30', ageMs: 30_000, expected: 'ok' },
    { threshold: '30', ageMs: 30_001, expected: 'fail' },
    { threshold: '900', ageMs: 900_000, expected: 'ok' },
    { threshold: '900', ageMs: 900_001, expected: 'fail' },
  ])(
    'uses the configured $threshold-second limit at the exact millisecond boundary ($ageMs ms)',
    async ({ threshold, ageMs, expected }) => {
      const nowMs = Date.parse('2026-10-29T12:00:00.000Z');
      const heartbeatAt = new Date(nowMs - ageMs).toISOString();
      const { controller, response, ownedRedis } = controllerWith(
        heartbeatAt,
        threshold,
      );
      jest.spyOn(Date, 'now').mockReturnValue(nowMs);

      const result = await controller.getWorker(response);

      expect(result).toEqual(
        expected === 'ok'
          ? { status: 'ok' }
          : { status: 'fail', reason: 'heartbeat_stale' },
      );
      expect(response.status).toHaveBeenCalledTimes(expected === 'fail' ? 1 : 0);
      if (expected === 'fail') expect(response.status).toHaveBeenCalledWith(503);
      expect(ownedRedis.mget).toHaveBeenCalledWith(
        workerHeartbeatRedisKey,
        workerHeartbeatStaleSecondsRedisKey,
      );
    },
  );

  it('uses the 120-second registry default when the Redis mirror is absent', async () => {
    const nowMs = Date.parse('2026-10-29T12:00:00.000Z');
    const { controller, response } = controllerWith(
      new Date(nowMs - 120_000).toISOString(),
      null,
    );
    jest.spyOn(Date, 'now').mockReturnValue(nowMs);

    await expect(controller.getWorker(response)).resolves.toEqual({
      status: 'ok',
    });
    expect(response.status).not.toHaveBeenCalled();
  });

  it('returns a minimal, classified failure when the heartbeat key is missing', async () => {
    const { controller, response } = controllerWith(null, '120');

    const result = await controller.getWorker(response);

    expect(result).toEqual({ status: 'fail', reason: 'heartbeat_missing' });
    expect(JSON.stringify(result)).not.toMatch(/heartbeatAgeSeconds|lastHeartbeatAt|redis\.internal/u);
    expect(response.status).toHaveBeenCalledWith(503);
  });

  it.each([
    { futureMs: workerHeartbeatFutureSkewToleranceMs, expected: 'ok' },
    { futureMs: workerHeartbeatFutureSkewToleranceMs + 1, expected: 'fail' },
  ])(
    'maps a future heartbeat at +$futureMs ms to $expected',
    async ({ futureMs, expected }) => {
      const nowMs = Date.parse('2026-10-29T12:00:00.000Z');
      const futureHeartbeat = new Date(nowMs + futureMs).toISOString();
      const { controller, response } = controllerWith(futureHeartbeat, '120');
      jest.spyOn(Date, 'now').mockReturnValue(nowMs);

      await expect(controller.getWorker(response)).resolves.toEqual(
        expected === 'ok'
          ? { status: 'ok' }
          : { status: 'fail', reason: 'heartbeat_invalid' },
      );
      if (expected === 'fail') expect(response.status).toHaveBeenCalledWith(503);
      else expect(response.status).not.toHaveBeenCalled();
    },
  );

  it('serves the worker heartbeat while setup is incomplete without reading setup state', async () => {
    const nowMs = Date.parse('2026-10-29T12:00:00.000Z');
    const heartbeatAt = new Date(nowMs).toISOString();
    const { controller, response, ownedRedis, prisma } = controllerWith(
      heartbeatAt,
      '120',
    );
    const readCompletedAt = jest.fn().mockResolvedValue('');
    const guard = new InstallSetupGuard({
      readCompletedAt,
    } as unknown as InstallSetupService);
    jest.spyOn(Date, 'now').mockReturnValue(nowMs);

    await expect(
      guard.canActivate(setupGateContext('GET', '/health/worker')),
    ).resolves.toBe(true);
    await expect(controller.getWorker(response)).resolves.toEqual({
      status: 'ok',
    });

    expect(readCompletedAt).not.toHaveBeenCalled();
    expect(ownedRedis.mget).toHaveBeenCalledWith(
      workerHeartbeatRedisKey,
      workerHeartbeatStaleSecondsRedisKey,
    );
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(response.status).not.toHaveBeenCalled();
  });

  it('serves the worker heartbeat during a setup database outage without exposing database details', async () => {
    const nowMs = Date.parse('2026-10-29T12:00:00.000Z');
    const heartbeatAt = new Date(nowMs).toISOString();
    const { controller, response, ownedRedis, prisma } = controllerWith(
      heartbeatAt,
      '120',
    );
    const readCompletedAt = jest.fn().mockRejectedValue(
      Object.assign(new Error('connection refused at db.internal'), {
        code: 'P1001',
      }),
    );
    const guard = new InstallSetupGuard({
      readCompletedAt,
    } as unknown as InstallSetupService);
    jest.spyOn(Date, 'now').mockReturnValue(nowMs);

    await expect(
      guard.canActivate(setupGateContext('GET', '/health/worker')),
    ).resolves.toBe(true);
    const result = await controller.getWorker(response);

    expect(result).toEqual({ status: 'ok' });
    expect(JSON.stringify(result)).not.toContain('db.internal');
    expect(readCompletedAt).not.toHaveBeenCalled();
    expect(ownedRedis.mget).toHaveBeenCalledTimes(1);
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('returns a sanitized worker failure if Redis is also unavailable', async () => {
    const { controller, response, ownedRedis, prisma, telemetry, telemetryLogger } = controllerWith(
      null,
      '120',
    );
    ownedRedis.mget.mockRejectedValue(
      new Error('connect ECONNREFUSED redis.internal:6379 secret=redis-password'),
    );
    const readCompletedAt = jest.fn().mockRejectedValue(
      Object.assign(new Error('connection refused at db.internal'), {
        code: 'P1001',
      }),
    );
    const guard = new InstallSetupGuard({
      readCompletedAt,
    } as unknown as InstallSetupService);

    await expect(
      guard.canActivate(setupGateContext('GET', '/health/worker')),
    ).resolves.toBe(true);
    const result = await controller.getWorker(response);

    expect(result).toEqual({ status: 'fail', reason: 'redis_unavailable' });
    expect(response.status).toHaveBeenCalledWith(503);
    expect(telemetry.snapshot().probeResults).toContainEqual({
      probe: 'worker_heartbeat',
      outcome: 'failure',
      errorCategory: 'redis_unavailable',
      count: 1,
    });
    expect(JSON.stringify(telemetryLogger.warn.mock.calls)).not.toMatch(/redis\.internal|redis-password|db\.internal/u);
    expect(JSON.stringify(result)).not.toMatch(/heartbeatAgeSeconds|redis\.internal|redis-password|db\.internal/u);
    expect(readCompletedAt).not.toHaveBeenCalled();
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('HealthController readiness telemetry', () => {
  it('records lifecycle transitions while keeping the readiness response contract unchanged', async () => {
    const { controller, response, telemetry, telemetryLogger } = controllerWith(null, '120');

    const result = await controller.getReadiness(response);

    expect(result).toEqual({
      status: 'fail',
      lifecycle: 'starting',
      degradedReasons: [],
      checks: {
        database: 'not_checked',
        redis: 'not_checked',
        auditAnchor: 'not_checked',
        websocketAdapter: 'not_checked',
        schema: 'not_checked',
        databaseWrite: 'not_checked',
        queue: 'not_checked',
        lifecycle: 'fail',
      },
    });
    expect(response.status).toHaveBeenCalledWith(503);
    expect(telemetry.snapshot().readinessTransitions).toEqual([
      { status: 'fail', lifecycle: 'starting', reason: 'lifecycle_starting', count: 1 },
    ]);
    expect(telemetryLogger.warn).toHaveBeenCalledWith(
      'health_readiness_transition from=unknown to=fail lifecycle=starting reason=lifecycle_starting',
      healthProbeTelemetryLogContext,
    );
  });
});
