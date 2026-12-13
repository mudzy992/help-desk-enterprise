import { Module } from '@nestjs/common';
import { CacheInvalidationModule } from '../../common/cache-invalidation/cache-invalidation.module';
import { AuthenticationModule } from '../authentication/authentication.module';
import { AuthorizationModule } from '../authorization/authorization.module';
import { SecurityModule } from '../security/security.module';
import { SettingsModule } from '../settings/settings.module';
import { ConfigVersioningConfigurationLoader } from './config-versioning-configuration.loader';
import { ConfigVersioningController } from './config-versioning.controller';
import { ConfigVersionAuditService } from './config-version-audit.service';
import { ConfigVersioningRepository } from './config-versioning.repository';
import { ConfigVersioningService } from './config-versioning.service';
import { ConfigPackageService } from './package/config-package.service';
import { ConfigurationInvalidationDispatcher } from './configuration-invalidation.dispatcher';

@Module({
  imports: [
    AuthenticationModule,
    AuthorizationModule,
    SettingsModule,
    SecurityModule,
    // W3.69 (`BA-config-versioning-17`): the outbox-backed invalidation an apply
    // schedules; the dispatcher below is its delivery path.
    CacheInvalidationModule,
  ],
  controllers: [ConfigVersioningController],
  providers: [
    ConfigVersioningConfigurationLoader,
    ConfigVersioningRepository,
    ConfigVersioningService,
    ConfigPackageService,
    // W3.92 (`BA-config-versioning-19`): the read/refusal history the controller writes.
    ConfigVersionAuditService,
    /*
      W3.69 (`BA-config-versioning-17`): mandatory, not optional - a module without it
      would commit activations whose cross-instance notice nobody delivers. It also
      subscribes this instance to the notices the others deliver.
    */
    ConfigurationInvalidationDispatcher,
  ],
  exports: [ConfigVersioningService, ConfigurationInvalidationDispatcher],
})
export class ConfigVersioningModule {}
