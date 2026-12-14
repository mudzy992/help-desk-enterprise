import { Global, Module } from '@nestjs/common';
import { AdminConfigChangeInterceptor } from './admin-config-change.interceptor';
import { AdminConfigRealtimeHub } from './admin-config-realtime.hub';
import { AdminConfigRealtimeSubscriberService } from './admin-config-realtime.subscriber';
import { GroupScopeRealtimeHub } from './group-scope-realtime.hub';

/** Package 1.7 (R1–R2): global so any config controller can opt in. */
@Global()
@Module({
  providers: [
    AdminConfigRealtimeHub,
    AdminConfigChangeInterceptor,
    AdminConfigRealtimeSubscriberService,
    GroupScopeRealtimeHub,
  ],
  exports: [
    AdminConfigRealtimeHub,
    AdminConfigChangeInterceptor,
    AdminConfigRealtimeSubscriberService,
    GroupScopeRealtimeHub,
  ],
})
export class AdminRealtimeModule {}
