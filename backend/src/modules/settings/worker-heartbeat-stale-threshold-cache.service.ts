import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import type Redis from 'ioredis';
import { redisTokens } from '../../common/redis/redis.tokens';
import { settingKeys } from './setting-keys';
import { SettingsService } from './settings.service';
import { cacheWorkerHeartbeatStaleSeconds } from './worker-heartbeat-staleness';

const refreshIntervalMs = 60_000;

/**
 * Materializes the DB-backed worker stale threshold in Redis for readers that
 * must remain database-free (notably `worker-health.js`). SettingsService also
 * mirrors successful writes immediately; this startup/periodic sync repairs a
 * missing Redis key and direct settings writes without making Redis authoritative.
 */
@Injectable()
export class WorkerHeartbeatStaleThresholdCacheService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(WorkerHeartbeatStaleThresholdCacheService.name);
  private refreshInFlight: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly settings: SettingsService,
    @Optional() @Inject(redisTokens.client) private readonly redis?: Redis,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.refresh();
    this.timer = setInterval(() => {
      void this.refresh();
    }, refreshIntervalMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  refresh(): Promise<void> {
    if (this.redis === undefined) return Promise.resolve();
    if (this.refreshInFlight !== null) return this.refreshInFlight;

    this.refreshInFlight = this.readAndCache().finally(() => {
      this.refreshInFlight = null;
    });
    return this.refreshInFlight;
  }

  private async readAndCache(): Promise<void> {
    try {
      const value = await this.settings.getSetting(
        settingKeys.privateOpsThresholdsWorkerHeartbeatStaleSeconds,
      );
      await cacheWorkerHeartbeatStaleSeconds(this.redis, value);
    } catch (error) {
      // Keep the last known mirror. A failed DB read must not overwrite a
      // configured value with the default; the next periodic refresh retries.
      this.logger.warn(
        `worker_heartbeat_stale_threshold_cache_refresh_failed reason=${error instanceof Error ? error.name : 'UnknownError'}`,
      );
    }
  }
}
