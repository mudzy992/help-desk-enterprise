import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { RecentRequestLogBuffer } from '../../common/request-context/recent-request-log.buffer';
import {
  assertRequestLogRetentionDays,
  defaultRequestLogRetentionDays,
} from '../../common/request-context/request-context.constants';
import { RecentRequestLogStore } from '../../common/request-context/recent-request-log.store';
import { SettingsService } from '../settings/settings.service';
import { settingKeys } from '../settings/setting-keys';

const retentionRefreshIntervalMs = 60_000;

/**
 * Applies the configured recent-request-log retention independently of a
 * support-bundle request. Settings are refreshed periodically so an admin
 * change reaches every API replica without requiring a restart.
 */
@Injectable()
export class RecentRequestLogRetentionService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(RecentRequestLogRetentionService.name);
  private timer: NodeJS.Timeout | null = null;
  private refreshInProgress: Promise<void> | null = null;

  constructor(
    private readonly settingsService: SettingsService,
    private readonly requestLogBuffer: RecentRequestLogBuffer,
    private readonly requestLogStore: RecentRequestLogStore,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.refreshRetentionPolicy();
    this.timer = setInterval(() => {
      void this.refreshRetentionPolicy();
    }, retentionRefreshIntervalMs);
    this.timer.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.refreshInProgress;
  }

  async refreshRetentionPolicy(): Promise<void> {
    if (this.refreshInProgress !== null) {
      await this.refreshInProgress;
      return;
    }
    const refresh = this.readAndApplyRetentionPolicy();
    this.refreshInProgress = refresh;
    try {
      await refresh;
    } finally {
      this.refreshInProgress = null;
    }
  }

  private async readAndApplyRetentionPolicy(): Promise<void> {
    let storedValue: unknown;
    try {
      storedValue = await this.settingsService.getSetting(
        settingKeys.privateObservabilityRequestLogRetentionDays,
      );
    } catch {
      // Keep the last applied (or safe default) policy during a settings/DB
      // outage; the next interval retries without blocking application work.
      this.logger.warn('recent_request_log_retention_setting_unavailable');
      return;
    }

    let retentionDays = defaultRequestLogRetentionDays;
    if (storedValue !== undefined) {
      try {
        if (typeof storedValue !== 'number') {
          throw new RangeError('invalid request log retention value');
        }
        assertRequestLogRetentionDays(storedValue);
        retentionDays = storedValue;
      } catch {
        // A stale or manually corrupted AppSetting must not create an
        // unbounded retention window. Use the same safe default as startup.
        this.logger.warn('recent_request_log_retention_setting_invalid');
      }
    }

    this.requestLogBuffer.setRetentionDays(retentionDays);
    await this.requestLogStore.applyRetentionDays(retentionDays);
  }
}
