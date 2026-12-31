import { RecentRequestLogBuffer } from '../../common/request-context/recent-request-log.buffer';
import { RecentRequestLogStore } from '../../common/request-context/recent-request-log.store';
import { SettingsService } from '../settings/settings.service';
import { settingKeys } from '../settings/setting-keys';
import { RecentRequestLogRetentionService } from './recent-request-log-retention.service';

describe('RecentRequestLogRetentionService (W9.23, BA-obs-09)', () => {
  const getSetting = jest.fn();
  const setBufferRetention = jest.fn();
  const applyStoreRetention = jest.fn();
  let service: RecentRequestLogRetentionService;

  beforeEach(() => {
    jest.clearAllMocks();
    getSetting.mockResolvedValue(14);
    applyStoreRetention.mockResolvedValue(undefined);
    service = new RecentRequestLogRetentionService(
      { getSetting } as unknown as SettingsService,
      {
        setRetentionDays: setBufferRetention,
      } as unknown as RecentRequestLogBuffer,
      {
        applyRetentionDays: applyStoreRetention,
      } as unknown as RecentRequestLogStore,
    );
  });

  afterEach(async () => {
    await service.onApplicationShutdown();
  });

  it('applies the configured policy at application startup, before any export request', async () => {
    getSetting.mockResolvedValue(30);

    await service.onApplicationBootstrap();

    expect(getSetting).toHaveBeenCalledWith(
      settingKeys.privateObservabilityRequestLogRetentionDays,
    );
    expect(setBufferRetention).toHaveBeenCalledWith(30);
    expect(applyStoreRetention).toHaveBeenCalledWith(30);
  });

  it('refreshes and immediately prunes when the setting changes', async () => {
    getSetting.mockResolvedValueOnce(14).mockResolvedValueOnce(30);

    await service.refreshRetentionPolicy();
    await service.refreshRetentionPolicy();

    expect(setBufferRetention.mock.calls).toEqual([[14], [30]]);
    expect(applyStoreRetention.mock.calls).toEqual([[14], [30]]);
  });

  it('uses the safe default when a stored value is outside the hard bound', async () => {
    getSetting.mockResolvedValue(31);

    await service.refreshRetentionPolicy();

    expect(setBufferRetention).toHaveBeenCalledWith(14);
    expect(applyStoreRetention).toHaveBeenCalledWith(14);
  });

  it('keeps the last applied policy when the settings store is unavailable', async () => {
    getSetting.mockRejectedValue(new Error('database unavailable'));

    await service.refreshRetentionPolicy();

    expect(setBufferRetention).not.toHaveBeenCalled();
    expect(applyStoreRetention).not.toHaveBeenCalled();
  });
});
