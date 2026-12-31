import { Module } from '@nestjs/common';
import { RedisModule } from '../../common/redis/redis.module';
import { RecentRequestLogBuffer } from '../../common/request-context/recent-request-log.buffer';
import { RecentRequestLogStore } from '../../common/request-context/recent-request-log.store';
import { GlobalHttpPolicyModule } from '../../common/global-http-policy/global-http-policy.module';
import { AuthenticationModule } from '../authentication/authentication.module';
import { AuthorizationModule } from '../authorization/authorization.module';
import { AuditLogModule } from '../audit-log/audit-log.module';
import { SettingsModule } from '../settings/settings.module';
import { SecurityModule } from '../security/security.module';
import { ObservabilityConfigurationLoader } from './observability-configuration.loader';
import { RecentRequestLogRetentionService } from './recent-request-log-retention.service';
import { SupportBundleAdmissionControl } from './support-bundle-admission-control';
import { SupportBundleController } from './support-bundle.controller';
import { SupportBundleExportRequestStore } from './support-bundle-export-request-store';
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
    SecurityModule,
  ],
  controllers: [SupportBundleController],
  providers: [
    RecentRequestLogBuffer,
    RecentRequestLogStore,
    RecentRequestLogRetentionService,
    ObservabilityConfigurationLoader,
    SupportBundleRateLimiter,
    SupportBundleAdmissionControl,
    SupportBundleExportRequestStore,
    SupportBundleService,
  ],
  exports: [RecentRequestLogBuffer, RecentRequestLogStore],
})
export class ObservabilityModule {}
