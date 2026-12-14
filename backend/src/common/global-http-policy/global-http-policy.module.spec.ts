import type { Type } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { AuthorizationModule } from '../../modules/authorization/authorization.module';
import { AdminReadOnlyInterceptor } from '../../modules/authorization/admin-read-only.interceptor';
import { AuthorizationContextLoader } from '../../modules/authorization/authorization-context.loader';
import { ReadOnlyModeConfigurationLoader } from '../../modules/authorization/read-only-mode.configuration-loader';
import { InstallModule } from '../../modules/install/install.module';
import { InstallSetupGuard } from '../../modules/install/install-setup.guard';
import { InstallSetupService } from '../../modules/install/install-setup.service';
import { HttpRequestExceptionFilter } from '../request-context/http-exception.filter';
import {
  assertGlobalHttpProviderManifest,
  GLOBAL_HTTP_POLICY_PROVIDERS,
  GLOBAL_HTTP_PROVIDER_MANIFEST,
  GlobalHttpProviderManifestEntry,
  GlobalHttpPolicyModule,
} from './global-http-policy.module';

function moduleMetadata<T>(
  module: Type<unknown>,
  key: string,
): readonly T[] {
  return (Reflect.getMetadata(key, module) ?? []) as readonly T[];
}

function globalTokens(providers: readonly unknown[]): unknown[] {
  const globalTokens = new Set<unknown>([APP_GUARD, APP_INTERCEPTOR, APP_FILTER]);
  return providers
    .filter(
      (provider): provider is { provide: unknown } =>
        typeof provider === 'object' && provider !== null && 'provide' in provider,
    )
    .map(({ provide }) => provide)
    .filter((token) => globalTokens.has(token));
}

describe('GlobalHttpPolicyModule', () => {
  it('pins one central provider manifest in the established registration order', () => {
    expect(
      GLOBAL_HTTP_PROVIDER_MANIFEST.map(({ order, tokenName, provide, useExisting }) => ({
        order,
        tokenName,
        provide,
        implementation: useExisting.name,
      })),
    ).toEqual([
      {
        order: 1,
        tokenName: 'APP_GUARD',
        provide: APP_GUARD,
        implementation: 'InstallSetupGuard',
      },
      {
        order: 2,
        tokenName: 'APP_INTERCEPTOR',
        provide: APP_INTERCEPTOR,
        implementation: 'AdminReadOnlyInterceptor',
      },
      {
        order: 3,
        tokenName: 'APP_FILTER',
        provide: APP_FILTER,
        implementation: 'HttpRequestExceptionFilter',
      },
    ]);

    const providers = moduleMetadata<unknown>(
      GlobalHttpPolicyModule,
      MODULE_METADATA.PROVIDERS,
    );
    expect(providers).toEqual([
      InstallSetupGuard,
      AdminReadOnlyInterceptor,
      HttpRequestExceptionFilter,
      { provide: APP_GUARD, useExisting: InstallSetupGuard },
      { provide: APP_INTERCEPTOR, useExisting: AdminReadOnlyInterceptor },
      { provide: APP_FILTER, useExisting: HttpRequestExceptionFilter },
    ]);
    expect(GLOBAL_HTTP_POLICY_PROVIDERS).toEqual(providers.slice(3));
    expect(globalTokens(providers)).toEqual([
      APP_GUARD,
      APP_INTERCEPTOR,
      APP_FILTER,
    ]);
  });

  it('resolves feature dependencies through explicit module exports', () => {
    expect(
      moduleMetadata<unknown>(GlobalHttpPolicyModule, MODULE_METADATA.IMPORTS),
    ).toEqual([InstallModule, AuthorizationModule]);
    expect(
      moduleMetadata<unknown>(InstallModule, MODULE_METADATA.EXPORTS),
    ).toContain(InstallSetupService);
    expect(
      moduleMetadata<unknown>(AuthorizationModule, MODULE_METADATA.EXPORTS),
    ).toEqual(
      expect.arrayContaining([
        AuthorizationContextLoader,
        ReadOnlyModeConfigurationLoader,
      ]),
    );

    expect(
      moduleMetadata<unknown>(InstallModule, MODULE_METADATA.PROVIDERS),
    ).not.toContain(InstallSetupGuard);
    expect(
      moduleMetadata<unknown>(AuthorizationModule, MODULE_METADATA.PROVIDERS),
    ).not.toContain(AdminReadOnlyInterceptor);
    for (const featureModule of [InstallModule, AuthorizationModule]) {
      expect(
        globalTokens(moduleMetadata<unknown>(featureModule, MODULE_METADATA.PROVIDERS)),
      ).toEqual([]);
    }
  });

  it('rejects a duplicate global token instead of silently registering a second enhancer', () => {
    const duplicate = [...GLOBAL_HTTP_PROVIDER_MANIFEST] as GlobalHttpProviderManifestEntry[];
    duplicate[1] = { ...duplicate[0] };
    expect(() => assertGlobalHttpProviderManifest(duplicate)).toThrow(
      /Duplicate global HTTP provider token: APP_GUARD/u,
    );
  });

  it('rejects a missing provider', () => {
    expect(() =>
      assertGlobalHttpProviderManifest(GLOBAL_HTTP_PROVIDER_MANIFEST.slice(0, 2)),
    ).toThrow(/exactly 3 providers/u);
  });

  it('rejects a reordered provider manifest', () => {
    expect(() =>
      assertGlobalHttpProviderManifest([
        GLOBAL_HTTP_PROVIDER_MANIFEST[1],
        GLOBAL_HTTP_PROVIDER_MANIFEST[0],
        GLOBAL_HTTP_PROVIDER_MANIFEST[2],
      ]),
    ).toThrow(/order 1 must be APP_GUARD/u);
  });

  it('rejects changing the guard implementation or binding contract', () => {
    const wrongImplementation = [
      {
        ...GLOBAL_HTTP_PROVIDER_MANIFEST[0],
        useExisting: AdminReadOnlyInterceptor,
      },
      ...GLOBAL_HTTP_PROVIDER_MANIFEST.slice(1),
    ] as GlobalHttpProviderManifestEntry[];
    expect(() => assertGlobalHttpProviderManifest(wrongImplementation)).toThrow(
      /must use the existing InstallSetupGuard provider/u,
    );
  });
});
