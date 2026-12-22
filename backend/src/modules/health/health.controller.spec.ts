import { workerHeartbeatRedisKey } from '../integration-queue/integration-queue.constants';
import { HealthController } from './health.controller';
import { workerHeartbeatFutureSkewToleranceMs } from './health-probes';

describe('HealthController worker heartbeat', () => {
  afterEach(() => jest.restoreAllMocks());

  it('returns HTTP 503 instead of a healthy signal for a heartbeat beyond allowed clock skew', async () => {
    const nowMs = Date.parse('2026-10-29T12:00:00.000Z');
    const futureHeartbeat = new Date(nowMs + workerHeartbeatFutureSkewToleranceMs + 1).toISOString();
    const ownedRedis = {
      on: jest.fn(),
      connect: jest.fn().mockResolvedValue(undefined),
      get: jest.fn().mockResolvedValue(futureHeartbeat),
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
    jest.spyOn(Date, 'now').mockReturnValue(nowMs);

    await expect(controller.getWorker(response)).resolves.toEqual({
      status: 'fail',
      heartbeatAgeSeconds: null,
    });
    expect(response.status).toHaveBeenCalledWith(503);
    expect(ownedRedis.get).toHaveBeenCalledWith(workerHeartbeatRedisKey);
  });
});
