import { Module } from '@nestjs/common';
import { applicationSettings } from './definitions/application-settings';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { SETTINGS_REGISTRY } from './settings.registry-token';
import { SettingsRealtimeHub } from './settings-realtime.hub';
import { SettingsRealtimeSubscriberService } from './settings-realtime.subscriber';
import { SettingsService } from './settings.service';
import { WorkerHeartbeatStaleThresholdCacheService } from './worker-heartbeat-stale-threshold-cache.service';

@Module({
  providers: [
    {
      provide: SETTINGS_REGISTRY,
      useFactory: () => createSettingsRegistry(applicationSettings),
    },
    SettingsRealtimeHub,
    SettingsService,
    WorkerHeartbeatStaleThresholdCacheService,
    // W3.25 (`BA-settings-02`): subscribes to changes committed by other instances.
    SettingsRealtimeSubscriberService,
  ],
  exports: [SettingsService, SETTINGS_REGISTRY, SettingsRealtimeHub],
})
export class SettingsModule {}
