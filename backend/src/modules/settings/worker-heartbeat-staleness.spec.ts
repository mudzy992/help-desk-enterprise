import { opsSettings } from './definitions/ops-settings';
import { settingKeys } from './setting-keys';
import {
  cacheWorkerHeartbeatStaleSeconds,
  resolveWorkerHeartbeatStaleSeconds,
  workerHeartbeatStaleSecondsDefault,
  workerHeartbeatStaleSecondsMaximum,
  workerHeartbeatStaleSecondsMinimum,
  workerHeartbeatStaleSecondsRedisKey,
  workerHeartbeatStaleSecondsSettingKey,
} from './worker-heartbeat-staleness';

describe('worker heartbeat stale threshold', () => {
  it.each([
    [workerHeartbeatStaleSecondsMinimum, workerHeartbeatStaleSecondsMinimum],
    [workerHeartbeatStaleSecondsMaximum, workerHeartbeatStaleSecondsMaximum],
    [String(workerHeartbeatStaleSecondsMinimum), workerHeartbeatStaleSecondsMinimum],
    [String(workerHeartbeatStaleSecondsMaximum), workerHeartbeatStaleSecondsMaximum],
  ])('accepts a configured boundary value %s', (value, expected) => {
    expect(resolveWorkerHeartbeatStaleSeconds(value)).toBe(expected);
  });

  it.each([
    [workerHeartbeatStaleSecondsMinimum - 1],
    [workerHeartbeatStaleSecondsMaximum + 1],
    ['30.0'],
    ['30 seconds'],
    [null],
    [Number.NaN],
  ])('falls back for a missing, malformed, or out-of-range value (%s)', (value) => {
    expect(resolveWorkerHeartbeatStaleSeconds(value)).toBe(
      workerHeartbeatStaleSecondsDefault,
    );
  });

  it('shares the registry key, default, and configured range with the HTTP and CLI readers', () => {
    const definition = opsSettings.find(
      (entry) => entry.key === workerHeartbeatStaleSecondsSettingKey,
    );
    expect(settingKeys.privateOpsThresholdsWorkerHeartbeatStaleSeconds).toBe(
      workerHeartbeatStaleSecondsSettingKey,
    );
    expect(definition).toMatchObject({
      key: workerHeartbeatStaleSecondsSettingKey,
      valueType: 'number',
      defaultValue: workerHeartbeatStaleSecondsDefault,
    });
    expect(() => definition?.assertValue?.(workerHeartbeatStaleSecondsMinimum)).not.toThrow();
    expect(() => definition?.assertValue?.(workerHeartbeatStaleSecondsMaximum)).not.toThrow();
    expect(() => definition?.assertValue?.(workerHeartbeatStaleSecondsMinimum - 1)).toThrow();
    expect(() => definition?.assertValue?.(workerHeartbeatStaleSecondsMaximum + 1)).toThrow();
    expect(workerHeartbeatStaleSecondsRedisKey).toBe(
      'ops:thresholds:worker-heartbeat-stale-seconds',
    );
  });

  it('does not let a failed Redis mirror reject an authoritative settings write', async () => {
    const redis = { set: jest.fn().mockRejectedValue(new Error('Redis unavailable')) };

    await expect(cacheWorkerHeartbeatStaleSeconds(redis, 300)).resolves.toBeUndefined();
    expect(redis.set).toHaveBeenCalledWith(
      workerHeartbeatStaleSecondsRedisKey,
      '300',
    );
    await expect(cacheWorkerHeartbeatStaleSeconds(undefined, 300)).resolves.toBeUndefined();
  });
});
