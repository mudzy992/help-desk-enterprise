import { workerHeartbeatRedisKey } from '../modules/integration-queue/integration-queue.constants';
import { workerHeartbeatStaleSecondsRedisKey } from '../modules/settings/worker-heartbeat-staleness';
import { workerLifecycleRedisKey } from '../worker-lifecycle';
import { runWorkerHealthProbe } from './worker-health';

function redisWith(values: readonly (string | null)[]) {
  return {
    connect: jest.fn().mockResolvedValue(undefined),
    mget: jest.fn().mockResolvedValue(values),
  };
}

describe('worker-health CLI configured staleness', () => {
  const nowMs = Date.parse('2026-10-29T12:00:00.000Z');

  it.each([
    { threshold: '30', ageMs: 30_000, expected: 0 },
    { threshold: '30', ageMs: 30_001, expected: 1 },
    { threshold: '900', ageMs: 900_000, expected: 0 },
    { threshold: '900', ageMs: 900_001, expected: 1 },
  ])(
    'uses configured $threshold-second limit at the exact millisecond boundary ($ageMs ms)',
    async ({ threshold, ageMs, expected }) => {
      const redis = redisWith([
        new Date(nowMs - ageMs).toISOString(),
        JSON.stringify({ state: 'ready' }),
        threshold,
      ]);

      const result = await runWorkerHealthProbe(redis as never, nowMs);

      expect(result.exitCode).toBe(expected);
      expect(result.heartbeat.status).toBe(expected === 0 ? 'ok' : 'fail');
      expect(redis.mget).toHaveBeenCalledWith(
        workerHeartbeatRedisKey,
        workerLifecycleRedisKey,
        workerHeartbeatStaleSecondsRedisKey,
      );
    },
  );

  it('falls back to the registry default when the mirror is missing', async () => {
    const redis = redisWith([
      new Date(nowMs - 120_000).toISOString(),
      JSON.stringify({ state: 'ready' }),
      null,
    ]);

    await expect(runWorkerHealthProbe(redis as never, nowMs)).resolves.toMatchObject({
      ready: true,
      exitCode: 0,
      heartbeat: { status: 'ok', heartbeatAgeSeconds: 120 },
    });
  });
});
