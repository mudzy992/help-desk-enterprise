import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyRoutes,
  inspectApiHttpIngressSource,
  inspectControllerSource,
  inspectGlobalHttpProviderContract,
  inspectModuleSource,
  parseGlobalHttpProviderManifest,
  validateGlobalHttpProviderManifest,
  validatePublicHealthRouteContract,
} from "./check-backend-wiring.mjs";
import {
  globalHttpFeatureModuleFixtures,
  globalHttpPolicyFixture,
} from "./global-http-provider-fixtures.mjs";

test("inventariše HTTP metode, putanje i class/method guardove", () => {
  const routes = inspectControllerSource(`
    @Controller('tickets')
    @UseGuards(SessionGuard, RoleGuard)
    export class TicketsController {
      @Get(':id')
      one() {}

      @Post()
      @UseGuards(StepUpGuard)
      create() {}
    }
  `);
  assert.deepEqual(routes, [
    {
      controller: "TicketsController",
      handler: "one",
      method: "GET",
      path: "/tickets/:id",
      classGuards: ["SessionGuard", "RoleGuard"],
      methodGuards: [],
      guardBoundary: "explicit",
    },
    {
      controller: "TicketsController",
      handler: "create",
      method: "POST",
      path: "/tickets",
      classGuards: ["SessionGuard", "RoleGuard"],
      methodGuards: ["StepUpGuard"],
      guardBoundary: "explicit",
    },
  ]);
});

test("ne proglašava rutu javnom samo zato što nema lokalni guard", () => {
  const [route] = inspectControllerSource(`
    @Controller('privacy/notice')
    class NoticeController { @Get() show() {} }
  `);
  assert.equal(route.guardBoundary, "inherited-or-public");
  assert.deepEqual(route.classGuards, []);
  assert.deepEqual(route.methodGuards, []);
});

test("čuva dinamičku putanju kao review marker umjesto izmišljene vrijednosti", () => {
  const [route] = inspectControllerSource(`
    @Controller(prefix)
    class DynamicController { @Get(routeName) show() {} }
  `);
  assert.equal(route.path, "/{prefix}/{routeName}");
});

test("snapshotuje root module wiring nizove", () => {
  assert.deepEqual(
    inspectModuleSource(`
      @Module({
        imports: [ConfigModule, QueueModule.forRoot({})],
        controllers: [HealthController],
        providers: [WorkerRunner, { provide: APP_FILTER, useClass: Filter }],
        exports: [WorkerRunner],
      })
      export class WorkerModule {}
    `),
    {
      module: "WorkerModule",
      imports: ["ConfigModule", "QueueModule.forRoot({})"],
      controllers: ["HealthController"],
      providers: ["WorkerRunner", "{ provide: APP_FILTER, useClass: Filter }"],
      exports: ["WorkerRunner"],
    },
  );
});

test("odbija novu HTTP rutu bez guarda ili eksplicitne public/webhook klasifikacije", () => {
  const [route] = inspectControllerSource(`
    @Controller('new')
    class NewController { @Get() read() {} }
  `);
  assert.throws(
    () => classifyRoutes([{ source: "backend/src/modules/new/new.controller.ts", ...route }], { routes: {} }),
    /HTTP ruta nije eksplicitno klasifikovana: NewController.read/,
  );
});

test("guard je authenticated klasifikacija, a javni override mora imati eksplicitan dokaz", () => {
  const guarded = {
    source: "backend/src/modules/tickets/tickets.controller.ts",
    controller: "TicketsController",
    handler: "list",
    classGuards: ["SessionAuthenticationGuard"],
    methodGuards: [],
    guardBoundary: "explicit",
  };
  assert.deepEqual(classifyRoutes([guarded], { routes: {} })[0], {
    ...guarded,
    classification: "authenticated",
    policyOwner: "tickets",
    policyProof: "SessionAuthenticationGuard",
  });
  assert.throws(
    () => classifyRoutes([guarded], { routes: { "TicketsController.list": { classification: "public" } } }),
    /guarded ruta ne smije imati public\/webhook override/,
  );
  assert.throws(
    () => classifyRoutes([{ ...guarded, classGuards: ["RoleGuard"] }], { routes: {} }),
    /policy guard bez autentikacijske granice/,
  );
});

const healthControllerFixture = `
  @Controller('health')
  class HealthController {
    @Get() getHealth() {}
    @Get('e2e-target') getE2ETarget() {}
    @Get('ready') getReadiness() {}
    @Get('worker') getWorker() {}
  }
`;

test('public health routes stay anonymous, GET-only and on the reviewed paths', () => {
  const routes = inspectControllerSource(healthControllerFixture)
    .map((route) => ({
      ...route,
      classification: 'public',
      policyOwner: 'platform',
    }));
  assert.deepEqual(validatePublicHealthRouteContract(routes), [
    { controller: 'HealthController', handler: 'getHealth', method: 'GET', path: '/health', classification: 'public', ingressPolicy: 'GlobalHttpRateLimitMiddleware' },
    { controller: 'HealthController', handler: 'getE2ETarget', method: 'GET', path: '/health/e2e-target', classification: 'public', ingressPolicy: 'GlobalHttpRateLimitMiddleware' },
    { controller: 'HealthController', handler: 'getReadiness', method: 'GET', path: '/health/ready', classification: 'public', ingressPolicy: 'GlobalHttpRateLimitMiddleware' },
    { controller: 'HealthController', handler: 'getWorker', method: 'GET', path: '/health/worker', classification: 'public', ingressPolicy: 'GlobalHttpRateLimitMiddleware' },
  ]);
});

test('health route wiring rejects an accidental guard or path/method drift', () => {
  const guarded = inspectControllerSource(healthControllerFixture.replace(
    "@Controller('health')",
    "@Controller('health')\n  @UseGuards(SessionAuthenticationGuard)",
  )).map((route) => ({ ...route, classification: 'public', policyOwner: 'platform' }));
  assert.throws(
    () => validatePublicHealthRouteContract(guarded),
    /getHealth must remain anonymous GET \/health/u,
  );

  const wrongPath = inspectControllerSource(healthControllerFixture.replace("@Get('ready')", "@Post('ready')"))
    .map((route) => ({ ...route, classification: 'public', policyOwner: 'platform' }));
  assert.throws(
    () => validatePublicHealthRouteContract(wrongPath),
    /getReadiness must remain anonymous GET \/health\/ready/u,
  );
});

test('API bootstrap applies Node limits before listen and rate-limits before body parsers', () => {
  const source = `
    async function bootstrap() {
      const application = await NestFactory.create(AppModule, { bodyParser: false });
      applyApiHttpServerResourceBudget(application.getHttpServer() as BudgetedHttpServer);
      mountGlobalHttpRateLimitIngress(application, application.get(GlobalHttpRateLimitMiddleware));
      application.use(createSelectiveRawBodyJsonParser());
      application.use(createUrlencodedBodyParser());
      await application.listen(10001);
    }
  `;
  assert.deepEqual(inspectApiHttpIngressSource(source), {
    nodeHttpResourceBudget: 'applyApiHttpServerResourceBudget',
    budgetAppliedBeforeListen: true,
    ingressRateLimiter: 'GlobalHttpRateLimitMiddleware',
    rateLimiterBeforeBodyParsers: true,
  });
});

test('API ingress wiring rejects parser-first, implicit-parser and late-resource-budget regressions', () => {
  const source = `
    async function bootstrap() {
      const application = await NestFactory.create(AppModule, { bodyParser: false });
      applyApiHttpServerResourceBudget(application.getHttpServer() as BudgetedHttpServer);
      mountGlobalHttpRateLimitIngress(application, application.get(GlobalHttpRateLimitMiddleware));
      application.use(createSelectiveRawBodyJsonParser());
      application.use(createUrlencodedBodyParser());
      await application.listen(10001);
    }
  `;
  assert.throws(() => inspectApiHttpIngressSource(source.replace(
    'mountGlobalHttpRateLimitIngress(application, application.get(GlobalHttpRateLimitMiddleware));\n      application.use(createSelectiveRawBodyJsonParser());',
    'application.use(createSelectiveRawBodyJsonParser());\n      mountGlobalHttpRateLimitIngress(application, application.get(GlobalHttpRateLimitMiddleware));',
  )), /must run before body parsers/u);
  assert.throws(
    () => inspectApiHttpIngressSource(source.replace('{ bodyParser: false }', '{}')),
    /Nest bodyParser must be disabled/u,
  );
  const lateBudget = source
    .replace('      applyApiHttpServerResourceBudget(application.getHttpServer() as BudgetedHttpServer);\n', '')
    .replace(
      '      await application.listen(10001);',
      '      await application.listen(10001);\n      applyApiHttpServerResourceBudget(application.getHttpServer() as BudgetedHttpServer);',
    );
  assert.throws(
    () => inspectApiHttpIngressSource(lateBudget),
    /must be applied after Nest creation and before listen/u,
  );
});

function globalHttpFixtureContract(
  moduleSources = globalHttpFeatureModuleFixtures,
  rootModules = globalHttpFeatureModuleFixtures
    .filter(({ file }) => file.endsWith("app.module.ts") || file.endsWith("worker.module.ts"))
    .map(({ file, source }) => ({ source: file, ...inspectModuleSource(source, file) })),
  centralSource = globalHttpPolicyFixture,
) {
  return inspectGlobalHttpProviderContract({
    centralSource,
    moduleSources: [
      { file: "backend/src/common/global-http-policy/global-http-policy.module.ts", source: centralSource },
      ...moduleSources,
    ],
    rootModules,
  });
}

test("global HTTP manifest pins central owner, implementations, and registration order", () => {
  const entries = parseGlobalHttpProviderManifest(globalHttpPolicyFixture, "global-http-policy.module.ts");
  assert.deepEqual(entries, [
    { order: 1, tokenName: "APP_GUARD", provide: "APP_GUARD", implementation: "InstallSetupGuard" },
    { order: 2, tokenName: "APP_INTERCEPTOR", provide: "APP_INTERCEPTOR", implementation: "AdminReadOnlyInterceptor" },
    { order: 3, tokenName: "APP_FILTER", provide: "APP_FILTER", implementation: "HttpRequestExceptionFilter" },
  ]);
  assert.deepEqual(globalHttpFixtureContract(), {
    ownerModule: "GlobalHttpPolicyModule",
    source: "backend/src/common/global-http-policy/global-http-policy.module.ts",
    providers: [
      { order: 1, token: "APP_GUARD", useExisting: "InstallSetupGuard" },
      { order: 2, token: "APP_INTERCEPTOR", useExisting: "AdminReadOnlyInterceptor" },
      { order: 3, token: "APP_FILTER", useExisting: "HttpRequestExceptionFilter" },
    ],
  });
});

test("global HTTP manifest rejects duplicate, missing, and reordered registrations", () => {
  const entries = parseGlobalHttpProviderManifest(globalHttpPolicyFixture, "global-http-policy.module.ts");
  const duplicate = [...entries];
  duplicate[1] = { ...duplicate[0] };
  assert.throws(() => validateGlobalHttpProviderManifest(duplicate), /dupliran globalni HTTP provider/);
  assert.throws(() => validateGlobalHttpProviderManifest(entries.slice(0, 2)), /tačno 3/u);
  assert.throws(
    () => validateGlobalHttpProviderManifest([entries[1], entries[0], entries[2]]),
    /red 1 mora biti APP_GUARD/u,
  );
});

test("global HTTP manifest rejects a changed enhancer implementation", () => {
  const entries = parseGlobalHttpProviderManifest(globalHttpPolicyFixture, "global-http-policy.module.ts");
  const wrongImplementation = [
    { ...entries[0], implementation: "AdminReadOnlyInterceptor" },
    ...entries.slice(1),
  ];
  assert.throws(
    () => validateGlobalHttpProviderManifest(wrongImplementation),
    /APP_GUARD -> InstallSetupGuard/u,
  );
});

test("global APP_* providers cannot be registered from a feature module", () => {
  const rogueModule = {
    file: "backend/src/modules/install/rogue-http-policy.module.ts",
    source: `
      import { APP_GUARD as FEATURE_GUARD } from '@nestjs/core';
      @Module({ providers: [{ provide: FEATURE_GUARD, useExisting: InstallSetupGuard }] })
      export class RogueHttpPolicyModule {}
    `,
  };
  assert.throws(
    () => globalHttpFixtureContract([...globalHttpFeatureModuleFixtures, rogueModule]),
    /moraju biti vlasništvo centralnog modula/u,
  );
});

test("a global enhancer implementation cannot be instantiated from a feature module", () => {
  const duplicateInstance = {
    file: "backend/src/modules/authorization/secondary-policy.module.ts",
    source: `@Module({ providers: [AdminReadOnlyInterceptor] }) export class SecondaryPolicyModule {}`,
  };
  assert.throws(
    () => globalHttpFixtureContract([...globalHttpFeatureModuleFixtures, duplicateInstance]),
    /global HTTP enhancer instance mora biti centralna/u,
  );
});

test("global rate limiter service and middleware have one central owner", () => {
  const duplicateInstance = {
    file: "backend/src/modules/tickets/secondary-rate-limit.module.ts",
    source: `@Module({ providers: [GlobalHttpRateLimiter] }) export class SecondaryRateLimitModule {}`,
  };
  assert.throws(
    () => globalHttpFixtureContract([...globalHttpFeatureModuleFixtures, duplicateInstance]),
    /globalni rate-limit provider mora biti centralan/u,
  );
});

test("HTTP policy is rejected from the worker root", () => {
  const roots = globalHttpFeatureModuleFixtures
    .filter(({ file }) => file.endsWith("app.module.ts") || file.endsWith("worker.module.ts"))
    .map(({ file, source }) => ({ source: file, ...inspectModuleSource(source, file) }))
    .map((entry) => entry.module === "WorkerModule"
      ? { ...entry, imports: ["GlobalHttpPolicyModule"] }
      : entry);
  assert.throws(
    () => globalHttpFixtureContract(globalHttpFeatureModuleFixtures, roots),
    /WorkerModule ne smije importovati/u,
  );
});

test("API root cannot silently lose the central HTTP policy module", () => {
  const roots = globalHttpFeatureModuleFixtures
    .filter(({ file }) => file.endsWith("app.module.ts") || file.endsWith("worker.module.ts"))
    .map(({ file, source }) => ({ source: file, ...inspectModuleSource(source, file) }))
    .map((entry) => entry.module === "AppModule" ? { ...entry, imports: [] } : entry);
  assert.throws(
    () => globalHttpFixtureContract(globalHttpFeatureModuleFixtures, roots),
    /AppModule mora importovati GlobalHttpPolicyModule/u,
  );
});
