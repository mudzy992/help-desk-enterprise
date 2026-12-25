export const globalHttpPolicyFixture = `
import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { InstallModule } from '../../modules/install/install.module';
import { InstallSetupGuard } from '../../modules/install/install-setup.guard';
import { AuthorizationModule } from '../../modules/authorization/authorization.module';
import { AdminReadOnlyInterceptor } from '../../modules/authorization/admin-read-only.interceptor';
import { HttpRequestExceptionFilter } from '../request-context/http-exception.filter';
import { globalHttpRateLimitTokens, loadGlobalHttpRateLimitConfiguration } from './global-http-rate-limit.configuration';
import { GlobalHttpRateLimiter } from './global-http-rate-limit';
import { GlobalHttpRateLimitMiddleware } from './global-http-rate-limit.middleware';
export const GLOBAL_HTTP_PROVIDER_MANIFEST = [
  { order: 1, tokenName: 'APP_GUARD', provide: APP_GUARD, useExisting: InstallSetupGuard },
  { order: 2, tokenName: 'APP_INTERCEPTOR', provide: APP_INTERCEPTOR, useExisting: AdminReadOnlyInterceptor },
  { order: 3, tokenName: 'APP_FILTER', provide: APP_FILTER, useExisting: HttpRequestExceptionFilter },
] as const;
@Module({
  imports: [InstallModule, AuthorizationModule],
  providers: [
    InstallSetupGuard,
    AdminReadOnlyInterceptor,
    HttpRequestExceptionFilter,
    ...GLOBAL_HTTP_POLICY_PROVIDERS,
    { provide: globalHttpRateLimitTokens.configuration, useFactory: () => loadGlobalHttpRateLimitConfiguration() },
    GlobalHttpRateLimiter,
    GlobalHttpRateLimitMiddleware,
  ],
  exports: [GlobalHttpRateLimitMiddleware, globalHttpRateLimitTokens.configuration],
})
export class GlobalHttpPolicyModule {}
`;

export const globalHttpFeatureModuleFixtures = [
  {
    file: 'backend/src/modules/install/install.module.ts',
    source: `@Module({ providers: [InstallSetupService], exports: [InstallSetupService] }) export class InstallModule {}`,
  },
  {
    file: 'backend/src/modules/authorization/authorization.module.ts',
    source: `@Module({ providers: [AuthorizationContextLoader, ReadOnlyModeConfigurationLoader], exports: [AuthorizationContextLoader, ReadOnlyModeConfigurationLoader] }) export class AuthorizationModule {}`,
  },
  {
    file: 'backend/src/modules/observability/observability.module.ts',
    source: `@Module({ providers: [SupportBundleService] }) export class ObservabilityModule {}`,
  },
  {
    file: 'backend/src/app.module.ts',
    source: `@Module({ imports: [GlobalHttpPolicyModule] }) export class AppModule {}`,
  },
  {
    file: 'backend/src/worker.module.ts',
    source: `@Module({ imports: [WorkerJobsModule] }) export class WorkerModule {}`,
  },
];
