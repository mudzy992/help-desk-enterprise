import { Module, type Provider, type Type } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { AuthorizationModule } from '../../modules/authorization/authorization.module';
import { AdminReadOnlyInterceptor } from '../../modules/authorization/admin-read-only.interceptor';
import { InstallModule } from '../../modules/install/install.module';
import { InstallSetupGuard } from '../../modules/install/install-setup.guard';
import { HttpRequestExceptionFilter } from '../request-context/http-exception.filter';
import {
  globalHttpRateLimitTokens,
  loadGlobalHttpRateLimitConfiguration,
} from './global-http-rate-limit.configuration';
import { GlobalHttpRateLimiter } from './global-http-rate-limit';
import { GlobalHttpRateLimitMiddleware } from './global-http-rate-limit.middleware';

export type GlobalHttpProviderTokenName =
  | 'APP_GUARD'
  | 'APP_INTERCEPTOR'
  | 'APP_FILTER';

type GlobalHttpProviderToken =
  | typeof APP_GUARD
  | typeof APP_INTERCEPTOR
  | typeof APP_FILTER;

export interface GlobalHttpProviderManifestEntry {
  readonly order: number;
  readonly tokenName: GlobalHttpProviderTokenName;
  readonly provide: GlobalHttpProviderToken;
  readonly useExisting: Type<unknown>;
}

/**
 * Single source of truth for global HTTP enhancer ownership and registration order.
 * Keep the API's established order: setup guard, admin read-only interceptor, then
 * exception envelope filter. Nest still applies each enhancer in its own category.
 */
export const GLOBAL_HTTP_PROVIDER_MANIFEST = [
  {
    order: 1,
    tokenName: 'APP_GUARD',
    provide: APP_GUARD,
    useExisting: InstallSetupGuard,
  },
  {
    order: 2,
    tokenName: 'APP_INTERCEPTOR',
    provide: APP_INTERCEPTOR,
    useExisting: AdminReadOnlyInterceptor,
  },
  {
    order: 3,
    tokenName: 'APP_FILTER',
    provide: APP_FILTER,
    useExisting: HttpRequestExceptionFilter,
  },
] as const satisfies readonly GlobalHttpProviderManifestEntry[];

const expectedGlobalHttpProviderManifest = [
  {
    order: 1,
    tokenName: 'APP_GUARD',
    provide: APP_GUARD,
    useExisting: InstallSetupGuard,
  },
  {
    order: 2,
    tokenName: 'APP_INTERCEPTOR',
    provide: APP_INTERCEPTOR,
    useExisting: AdminReadOnlyInterceptor,
  },
  {
    order: 3,
    tokenName: 'APP_FILTER',
    provide: APP_FILTER,
    useExisting: HttpRequestExceptionFilter,
  },
] as const;

/** Fail fast if the central HTTP policy manifest is incomplete, duplicated or reordered. */
export function assertGlobalHttpProviderManifest(
  manifest: readonly GlobalHttpProviderManifestEntry[],
): void {
  if (manifest.length !== expectedGlobalHttpProviderManifest.length) {
    throw new Error(
      `Global HTTP policy must register exactly ${expectedGlobalHttpProviderManifest.length} providers`,
    );
  }

  const seenTokens = new Set<GlobalHttpProviderToken>();
  const seenImplementations = new Set<Type<unknown>>();
  for (const [index, expected] of expectedGlobalHttpProviderManifest.entries()) {
    const actual = manifest[index];
    if (seenTokens.has(actual.provide)) {
      throw new Error(`Duplicate global HTTP provider token: ${actual.tokenName}`);
    }
    if (seenImplementations.has(actual.useExisting)) {
      throw new Error(
        `Global HTTP implementation is registered more than once: ${actual.useExisting.name}`,
      );
    }
    seenTokens.add(actual.provide);
    seenImplementations.add(actual.useExisting);
    if (
      actual.order !== expected.order ||
      actual.tokenName !== expected.tokenName ||
      actual.provide !== expected.provide
    ) {
      throw new Error(
        `Global HTTP provider order ${index + 1} must be ${expected.tokenName}`,
      );
    }
    if (actual.useExisting !== expected.useExisting) {
      throw new Error(
        `${expected.tokenName} must use the existing ${expected.useExisting.name} provider`,
      );
    }
  }
}

export function createGlobalHttpPolicyProviders(
  manifest: readonly GlobalHttpProviderManifestEntry[] =
    GLOBAL_HTTP_PROVIDER_MANIFEST,
): Provider[] {
  assertGlobalHttpProviderManifest(manifest);
  return manifest.map(({ provide, useExisting }) => ({ provide, useExisting }));
}

export const GLOBAL_HTTP_POLICY_PROVIDERS = createGlobalHttpPolicyProviders();

@Module({
  imports: [InstallModule, AuthorizationModule],
  providers: [
    InstallSetupGuard,
    AdminReadOnlyInterceptor,
    HttpRequestExceptionFilter,
    ...GLOBAL_HTTP_POLICY_PROVIDERS,
    {
      provide: globalHttpRateLimitTokens.configuration,
      useFactory: () => loadGlobalHttpRateLimitConfiguration(),
    },
    GlobalHttpRateLimiter,
    GlobalHttpRateLimitMiddleware,
  ],
  exports: [
    GlobalHttpRateLimitMiddleware,
    globalHttpRateLimitTokens.configuration,
  ],
})
export class GlobalHttpPolicyModule {}
