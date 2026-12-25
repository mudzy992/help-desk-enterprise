import { Module } from '@nestjs/common';
import { RedisModule } from '../../common/redis/redis.module';
import { RecentRequestLogBuffer } from '../../common/request-context/recent-request-log.buffer';
import { RecentRequestLogStore } from '../../common/request-context/recent-request-log.store';
import { GlobalHttpPolicyModule } from '../../common/global-http-policy/global-http-policy.module';
import { AuthenticationModule } from '../authentication/authentication.module';
import { AuthorizationModule } from '../authorization/authorization.module';
import { AuditLogModule } from '../audit-log/audit-log.module';
import { SettingsModule } from '../settings/settings.module';
import { ObservabilityConfigurationLoader } from './observability-configuration.loader';
import { SupportBundleAdmissionControl } from './support-bundle-admission-control';
import { SupportBundleController } from './support-bundle.controller';
import { SupportBundleRateLimiter } from './support-bundle-rate-limiter';
import { SupportBundleService } from './support-bundle.service';

@Module({
  imports: [
    RedisModule,
    GlobalHttpPolicyModule,
    AuthenticationModule,
    AuthorizationModule,
    SettingsModule,
    AuditLogModule,
  ],
  controllers: [SupportBundleController],
  providers: [
    RecentRequestLogBuffer,
    RecentRequestLogStore,
    ObservabilityConfigurationLoader,
    SupportBundleRateLimiter,
    SupportBundleAdmissionControl,
    SupportBundleService,
  ],
  exports: [RecentRequestLogBuffer, RecentRequestLogStore],
})
export class ObservabilityModule {}
