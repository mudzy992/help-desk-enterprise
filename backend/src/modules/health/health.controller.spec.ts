import { workerHeartbeatRedisKey } from '../integration-queue/integration-queue.constants';
import { workerHeartbeatStaleSecondsRedisKey } from '../settings/worker-heartbeat-staleness';
import { HealthController } from './health.controller';
import { workerHeartbeatFutureSkewToleranceMs } from './health-probes';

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
  const controller = new HealthController(
    {} as never,
    { getClient: () => sharedRedis } as never,
    { isReady: () => true } as never,
    { opts: { prefix: 'bull' } } as never,
  );
  const response = { status: jest.fn() };
  return { controller, response, ownedRedis };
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

      expect(result.status).toBe(expected);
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

    await expect(controller.getWorker(response)).resolves.toMatchObject({
      status: 'ok',
      heartbeatAgeSeconds: 120,
    });
    expect(response.status).not.toHaveBeenCalled();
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

      await expect(controller.getWorker(response)).resolves.toMatchObject({
        status: expected,
        heartbeatAgeSeconds: expected === 'ok' ? 0 : null,
      });
      if (expected === 'fail') expect(response.status).toHaveBeenCalledWith(503);
      else expect(response.status).not.toHaveBeenCalled();
    },
  );
});
