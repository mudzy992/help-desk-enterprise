import { Module } from '@nestjs/common';
import { AuthenticationModule } from '../authentication/authentication.module';
import { SettingsModule } from '../settings/settings.module';
import { AuthorizationContextLoader } from './authorization-context.loader';
import { AuthorizationService } from './authorization.service';
import { CurrentSessionController } from './current-session.controller';
import { OuAccessGuard } from './ou-access.guard';
import { ReadOnlyModeConfigurationLoader } from './read-only-mode.configuration-loader';
import { RoleGuard } from './role.guard';
import { ShadowAuthorizationService } from './shadow-authorization.service';

@Module({
  imports: [AuthenticationModule, SettingsModule],
  controllers: [CurrentSessionController],
  providers: [
    AuthorizationContextLoader,
    AuthorizationService,
    ShadowAuthorizationService,
    RoleGuard,
    OuAccessGuard,
    ReadOnlyModeConfigurationLoader,
  ],
  exports: [
    AuthorizationContextLoader,
    AuthorizationService,
    ShadowAuthorizationService,
    RoleGuard,
    OuAccessGuard,
    // W1.14: GlobalHttpPolicyModule owns AdminReadOnlyInterceptor.
    ReadOnlyModeConfigurationLoader,
  ],
})
export class AuthorizationModule {}
