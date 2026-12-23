import { Logger } from '@nestjs/common';
import { settingKeys } from './setting-keys';
import { SettingsService } from './settings.service';
import { WorkerHeartbeatStaleThresholdCacheService } from './worker-heartbeat-stale-threshold-cache.service';
import { workerHeartbeatStaleSecondsRedisKey } from './worker-heartbeat-staleness';

describe('WorkerHeartbeatStaleThresholdCacheService', () => {
  let service: WorkerHeartbeatStaleThresholdCacheService | undefined;
  let getSetting: jest.Mock;
  let set: jest.Mock;

  afterEach(() => {
    service?.onModuleDestroy();
    service = undefined;
    jest.restoreAllMocks();
  });

  it('seeds and refreshes the Redis mirror from the DB-backed setting', async () => {
    getSetting = jest.fn().mockResolvedValue(300);
    set = jest.fn().mockResolvedValue('OK');
    service = new WorkerHeartbeatStaleThresholdCacheService(
      { getSetting } as unknown as SettingsService,
      { set } as never,
    );

    await service.onModuleInit();
    expect(getSetting).toHaveBeenCalledWith(
      settingKeys.privateOpsThresholdsWorkerHeartbeatStaleSeconds,
    );
    expect(set).toHaveBeenCalledWith(workerHeartbeatStaleSecondsRedisKey, '300');

    getSetting.mockResolvedValue(900);
    await service.refresh();
    expect(set).toHaveBeenLastCalledWith(
      workerHeartbeatStaleSecondsRedisKey,
      '900',
    );
  });

  it('keeps the previous Redis value if the settings database read fails', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    getSetting = jest.fn().mockRejectedValue(new Error('database unavailable'));
    set = jest.fn().mockResolvedValue('OK');
    service = new WorkerHeartbeatStaleThresholdCacheService(
      { getSetting } as unknown as SettingsService,
      { set } as never,
    );

    await expect(service.onModuleInit()).resolves.toBeUndefined();
    expect(set).not.toHaveBeenCalled();
  });

  it('does not query the database when no Redis client is available', async () => {
    getSetting = jest.fn();
    service = new WorkerHeartbeatStaleThresholdCacheService(
      { getSetting } as unknown as SettingsService,
      undefined,
    );

    await expect(service.onModuleInit()).resolves.toBeUndefined();
    expect(getSetting).not.toHaveBeenCalled();
  });
});
