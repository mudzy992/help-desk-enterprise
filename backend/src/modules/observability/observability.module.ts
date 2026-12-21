import { Module } from '@nestjs/common';
import { RecentRequestLogBuffer } from '../../common/request-context/recent-request-log.buffer';
import { RecentRequestLogStore } from '../../common/request-context/recent-request-log.store';
import { AuthenticationModule } from '../authentication/authentication.module';
import { AuthorizationModule } from '../authorization/authorization.module';
import { AuditLogModule } from '../audit-log/audit-log.module';
import { SettingsModule } from '../settings/settings.module';
import { ObservabilityConfigurationLoader } from './observability-configuration.loader';
import { SupportBundleController } from './support-bundle.controller';
import { SupportBundleService } from './support-bundle.service';

@Module({
  imports: [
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
    SupportBundleService,
  ],
  exports: [RecentRequestLogBuffer, RecentRequestLogStore],
})
export class ObservabilityModule {}
