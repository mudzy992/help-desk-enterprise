#!/usr/bin/env node
/* global console */
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const httpDecorators = new Set(["Get", "Post", "Put", "Patch", "Delete", "Options", "Head", "All"]);
const globalHttpProviderTokens = new Set(["APP_GUARD", "APP_INTERCEPTOR", "APP_FILTER"]);
const expectedGlobalHttpProviders = [
  { order: 1, tokenName: "APP_GUARD", implementation: "InstallSetupGuard" },
  { order: 2, tokenName: "APP_INTERCEPTOR", implementation: "AdminReadOnlyInterceptor" },
  { order: 3, tokenName: "APP_FILTER", implementation: "HttpRequestExceptionFilter" },
];
const globalHttpPolicySource = "backend/src/common/global-http-policy/global-http-policy.module.ts";

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map((entry) => {
    const target = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(target) : target;
  }));
  return nested.flat();
}

function decorators(node) {
  return ts.canHaveDecorators(node) ? (ts.getDecorators(node) ?? []) : [];
}

function decoratorCall(node) {
  const expression = node.expression;
  if (ts.isCallExpression(expression)) {
    const name = ts.isIdentifier(expression.expression) ? expression.expression.text : expression.expression.getText();
    return { name, arguments: expression.arguments.map((argument) => argument.getText()) };
  }
  return { name: expression.getText(), arguments: [] };
}

function stringArgument(argument) {
  if (argument === undefined) return "";
  if ((argument.startsWith("'") && argument.endsWith("'")) || (argument.startsWith('"') && argument.endsWith('"'))) {
    return argument.slice(1, -1);
  }
  return `{${argument}}`;
}

function guardNames(list) {
  const guard = list.map(decoratorCall).find((entry) => entry.name === "UseGuards");
  return guard?.arguments ?? [];
}

export function inspectControllerSource(source, file = "controller.ts") {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const routes = [];
  for (const statement of tree.statements) {
    if (!ts.isClassDeclaration(statement) || statement.name === undefined) continue;
    const classDecorators = decorators(statement).map(decoratorCall);
    const controller = classDecorators.find((entry) => entry.name === "Controller");
    if (controller === undefined) continue;
    const prefix = stringArgument(controller.arguments[0]);
    const classGuards = guardNames(decorators(statement));
    for (const member of statement.members) {
      if (!ts.isMethodDeclaration(member) || member.name === undefined) continue;
      const methodDecorators = decorators(member).map(decoratorCall);
      const http = methodDecorators.find((entry) => httpDecorators.has(entry.name));
      if (http === undefined) continue;
      const methodGuards = guardNames(decorators(member));
      const routePath = stringArgument(http.arguments[0]);
      const fullPath = `/${[prefix, routePath].filter(Boolean).join("/")}`.replace(/\/{2,}/gu, "/");
      routes.push({
        controller: statement.name.text,
        handler: member.name.getText(),
        method: http.name.toUpperCase(),
        path: fullPath,
        classGuards,
        methodGuards,
        guardBoundary: classGuards.length + methodGuards.length > 0 ? "explicit" : "inherited-or-public",
      });
    }
  }
  return routes;
}

function arrayProperty(object, name) {
  const property = object.properties.find(
    (entry) => ts.isPropertyAssignment(entry) && entry.name.getText().replace(/["']/gu, "") === name,
  );
  if (!property || !ts.isPropertyAssignment(property) || !ts.isArrayLiteralExpression(property.initializer)) return [];
  return property.initializer.elements.map((entry) => entry.getText());
}

export function inspectModuleSource(source, file = "module.ts") {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  for (const statement of tree.statements) {
    if (!ts.isClassDeclaration(statement) || statement.name === undefined) continue;
    const moduleDecorator = decorators(statement).map(decoratorCall).find((entry) => entry.name === "Module");
    if (moduleDecorator === undefined) continue;
    const rawDecorator = decorators(statement).find((entry) => decoratorCall(entry).name === "Module");
    if (rawDecorator === undefined || !ts.isCallExpression(rawDecorator.expression)) continue;
    const metadata = rawDecorator.expression.arguments[0];
    if (!metadata || !ts.isObjectLiteralExpression(metadata)) continue;
    return {
      module: statement.name.text,
      imports: arrayProperty(metadata, "imports"),
      controllers: arrayProperty(metadata, "controllers"),
      providers: arrayProperty(metadata, "providers"),
      exports: arrayProperty(metadata, "exports"),
    };
  }
  throw new Error(`${file}: nije pronađen @Module class`);
}

function propertyNameText(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return name.getText();
}

function objectProperty(object, name) {
  return object.properties.find(
    (entry) => ts.isPropertyAssignment(entry) && propertyNameText(entry.name) === name,
  );
}

function unwrapExpression(expression) {
  let current = expression;
  while (
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isParenthesizedExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function callTarget(node) {
  if (!ts.isCallExpression(node)) return undefined;
  const expression = node.expression;
  if (ts.isIdentifier(expression)) return { owner: undefined, name: expression.text };
  if (ts.isPropertyAccessExpression(expression)) {
    return {
      owner: ts.isIdentifier(expression.expression)
        ? expression.expression.text
        : expression.expression.getText(),
      name: expression.name.text,
    };
  }
  return undefined;
}

function collectCallExpressions(tree) {
  const calls = [];
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const target = callTarget(node);
      if (target !== undefined) calls.push({ ...target, node });
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return calls;
}

export function inspectApiHttpIngressSource(
  source,
  file = "backend/src/main.ts",
) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const calls = collectCallExpressions(tree);
  const exactlyOne = (matches, contract) => {
    if (matches.length !== 1) {
      throw new Error(`${file}: mora postojati tačno jedan ${contract} poziv`);
    }
    return matches[0];
  };
  const applicationFactory = exactlyOne(
    calls.filter((entry) => entry.owner === "NestFactory" && entry.name === "create"),
    "NestFactory.create",
  );
  const serverBudget = exactlyOne(
    calls.filter((entry) => entry.owner === undefined && entry.name === "applyApiHttpServerResourceBudget"),
    "API Node HTTP resource budget",
  );
  const ingressLimiter = exactlyOne(
    calls.filter((entry) => entry.owner === undefined && entry.name === "mountGlobalHttpRateLimitIngress"),
    "global ingress limiter",
  );
  const jsonParser = exactlyOne(
    calls.filter((entry) => entry.owner === undefined && entry.name === "createSelectiveRawBodyJsonParser"),
    "JSON body parser",
  );
  const urlencodedParser = exactlyOne(
    calls.filter((entry) => entry.owner === undefined && entry.name === "createUrlencodedBodyParser"),
    "urlencoded body parser",
  );
  const listen = exactlyOne(
    calls.filter((entry) => entry.owner === "application" && entry.name === "listen"),
    "API HTTP listen",
  );

  const factoryOptions = applicationFactory.node.arguments[1] === undefined
    ? undefined
    : unwrapExpression(applicationFactory.node.arguments[1]);
  const bodyParserOption = factoryOptions !== undefined && ts.isObjectLiteralExpression(factoryOptions)
    ? objectProperty(factoryOptions, "bodyParser")?.initializer
    : undefined;
  if (bodyParserOption?.kind !== ts.SyntaxKind.FalseKeyword) {
    throw new Error(`${file}: Nest bodyParser must be disabled so ingress limiting precedes every body parser`);
  }
  const budgetTarget = serverBudget.node.arguments[0] === undefined
    ? undefined
    : unwrapExpression(serverBudget.node.arguments[0]);
  const budgetTargetCall = budgetTarget === undefined ? undefined : callTarget(budgetTarget);
  if (
    budgetTargetCall?.owner !== "application" ||
    budgetTargetCall.name !== "getHttpServer"
  ) {
    throw new Error(`${file}: Node HTTP resource budget must target application.getHttpServer()`);
  }
  const ingressArguments = ingressLimiter.node.arguments;
  if (
    ingressArguments.length !== 2 ||
    ingressArguments[0]?.getText(tree) !== "application" ||
    !ingressArguments[1]?.getText(tree).includes("GlobalHttpRateLimitMiddleware")
  ) {
    throw new Error(`${file}: ingress limiter must use the API application and central GlobalHttpRateLimitMiddleware`);
  }
  if (
    applicationFactory.node.end > serverBudget.node.getStart(tree) ||
    serverBudget.node.end > listen.node.getStart(tree)
  ) {
    throw new Error(`${file}: API Node HTTP resource budget must be applied after Nest creation and before listen`);
  }
  if (
    ingressLimiter.node.end > jsonParser.node.getStart(tree) ||
    ingressLimiter.node.end > urlencodedParser.node.getStart(tree) ||
    jsonParser.node.end > listen.node.getStart(tree) ||
    urlencodedParser.node.end > listen.node.getStart(tree)
  ) {
    throw new Error(`${file}: global ingress limiter must run before body parsers and all must precede listen`);
  }

  return {
    nodeHttpResourceBudget: "applyApiHttpServerResourceBudget",
    budgetAppliedBeforeListen: true,
    ingressRateLimiter: "GlobalHttpRateLimitMiddleware",
    rateLimiterBeforeBodyParsers: true,
  };
}

function staticExpressionName(expression) {
  if (expression === undefined) return undefined;
  const unwrapped = unwrapExpression(expression);
  if (ts.isIdentifier(unwrapped)) return unwrapped.text;
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) return unwrapped.text;
  return unwrapped.getText();
}

function findVariableDeclaration(tree, name) {
  for (const statement of tree.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name) return declaration;
    }
  }
  return undefined;
}

export function parseGlobalHttpProviderManifest(source, file = globalHttpPolicySource) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declaration = findVariableDeclaration(tree, "GLOBAL_HTTP_PROVIDER_MANIFEST");
  if (declaration?.initializer === undefined) {
    throw new Error(`${file}: nedostaje GLOBAL_HTTP_PROVIDER_MANIFEST`);
  }
  const initializer = unwrapExpression(declaration.initializer);
  if (!ts.isArrayLiteralExpression(initializer)) {
    throw new Error(`${file}: GLOBAL_HTTP_PROVIDER_MANIFEST mora biti statični niz`);
  }
  return initializer.elements.map((element, index) => {
    const entry = unwrapExpression(element);
    if (!ts.isObjectLiteralExpression(entry)) {
      throw new Error(`${file}: manifest stavka ${index + 1} mora biti objekt`);
    }
    const order = objectProperty(entry, "order")?.initializer;
    const tokenName = objectProperty(entry, "tokenName")?.initializer;
    const provide = objectProperty(entry, "provide")?.initializer;
    const useExisting = objectProperty(entry, "useExisting")?.initializer;
    if (!order || !ts.isNumericLiteral(unwrapExpression(order))) {
      throw new Error(`${file}: manifest stavka ${index + 1} nema numerički redoslijed`);
    }
    if (!tokenName || !ts.isStringLiteral(unwrapExpression(tokenName))) {
      throw new Error(`${file}: manifest stavka ${index + 1} nema tokenName string`);
    }
    if (!provide || !useExisting || objectProperty(entry, "useClass")) {
      throw new Error(`${file}: manifest stavka ${index + 1} mora koristiti provide/useExisting`);
    }
    return {
      order: Number(unwrapExpression(order).text),
      tokenName: unwrapExpression(tokenName).text,
      provide: staticExpressionName(provide),
      implementation: staticExpressionName(useExisting),
    };
  });
}

export function validateGlobalHttpProviderManifest(entries) {
  if (!Array.isArray(entries) || entries.length !== expectedGlobalHttpProviders.length) {
    throw new Error(`globalni HTTP manifest mora sadržavati tačno ${expectedGlobalHttpProviders.length} providera`);
  }
  const seen = new Set();
  for (const [index, expected] of expectedGlobalHttpProviders.entries()) {
    const actual = entries[index];
    if (seen.has(actual.tokenName) || seen.has(actual.provide)) {
      throw new Error(`dupliran globalni HTTP provider: ${actual.tokenName}`);
    }
    seen.add(actual.tokenName);
    seen.add(actual.provide);
    if (
      actual.order !== expected.order ||
      actual.tokenName !== expected.tokenName ||
      actual.provide !== expected.tokenName ||
      actual.implementation !== expected.implementation
    ) {
      throw new Error(
        `globalni HTTP manifest red ${index + 1} mora biti ${expected.tokenName} -> ${expected.implementation}`,
      );
    }
  }
  return entries;
}

function importedGlobalHttpTokens(source, file) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const aliases = new Map();
  const namespaceAliases = new Set();
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (statement.moduleSpecifier.text !== "@nestjs/core" || !statement.importClause?.namedBindings) continue;
    const bindings = statement.importClause.namedBindings;
    if (ts.isNamespaceImport(bindings)) {
      namespaceAliases.add(bindings.name.text);
      continue;
    }
    for (const specifier of bindings.elements) {
      const imported = specifier.propertyName?.text ?? specifier.name.text;
      if (globalHttpProviderTokens.has(imported)) aliases.set(specifier.name.text, imported);
    }
  }
  return { aliases, namespaceAliases };
}

function globalHttpTokenFromExpression(expression, aliases, namespaceAliases) {
  const unwrapped = unwrapExpression(expression);
  if (ts.isIdentifier(unwrapped)) {
    if (globalHttpProviderTokens.has(unwrapped.text)) return unwrapped.text;
    return aliases.get(unwrapped.text);
  }
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return globalHttpProviderTokens.has(unwrapped.text) ? unwrapped.text : undefined;
  }
  if (
    ts.isPropertyAccessExpression(unwrapped) &&
    ts.isIdentifier(unwrapped.expression) &&
    namespaceAliases.has(unwrapped.expression.text) &&
    globalHttpProviderTokens.has(unwrapped.name.text)
  ) {
    return unwrapped.name.text;
  }
  return undefined;
}

function findGlobalHttpProviderReferences(source, file) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const { aliases, namespaceAliases } = importedGlobalHttpTokens(source, file);
  const references = [];
  const visit = (node) => {
    if (ts.isPropertyAssignment(node) && propertyNameText(node.name) === "provide") {
      const token = globalHttpTokenFromExpression(node.initializer, aliases, namespaceAliases);
      if (token !== undefined) references.push(token);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return { imports: [...aliases.values()], references };
}

function moduleSourceByName(moduleSources, fileSuffix) {
  return moduleSources.find((entry) => entry.file.endsWith(fileSuffix));
}

export function inspectGlobalHttpProviderContract({ centralSource, moduleSources, rootModules }) {
  const central = inspectModuleSource(centralSource, globalHttpPolicySource);
  if (central.module !== "GlobalHttpPolicyModule") {
    throw new Error(`${globalHttpPolicySource}: globalni provider manifest mora pripadati GlobalHttpPolicyModule`);
  }
  if (JSON.stringify(central.imports) !== JSON.stringify(["InstallModule", "AuthorizationModule"])) {
    throw new Error(`${globalHttpPolicySource}: očekuju se samo InstallModule i AuthorizationModule`);
  }
  const enhancerProviders = [
    "InstallSetupGuard",
    "AdminReadOnlyInterceptor",
    "HttpRequestExceptionFilter",
    "...GLOBAL_HTTP_POLICY_PROVIDERS",
  ];
  if (
    JSON.stringify(central.providers.slice(0, enhancerProviders.length)) !==
    JSON.stringify(enhancerProviders)
  ) {
    throw new Error(`${globalHttpPolicySource}: globalni enhancer-i moraju biti centralno registrovani tačno jednom`);
  }
  const limiterConfigurationProvider = central.providers[4] ?? "";
  if (
    central.providers.length !== 7 ||
    !limiterConfigurationProvider.includes("globalHttpRateLimitTokens.configuration") ||
    !limiterConfigurationProvider.includes("loadGlobalHttpRateLimitConfiguration") ||
    central.providers[5] !== "GlobalHttpRateLimiter" ||
    central.providers[6] !== "GlobalHttpRateLimitMiddleware" ||
    JSON.stringify(central.exports) !== JSON.stringify([
      "GlobalHttpRateLimitMiddleware",
      "globalHttpRateLimitTokens.configuration",
    ])
  ) {
    throw new Error(`${globalHttpPolicySource}: limiter konfiguracija, servis i middleware moraju biti centralno registrovani/izvezeni tačno jednom`);
  }

  const manifest = validateGlobalHttpProviderManifest(
    parseGlobalHttpProviderManifest(centralSource, globalHttpPolicySource),
  );
  const installModule = moduleSourceByName(moduleSources, "modules/install/install.module.ts");
  const authorizationModule = moduleSourceByName(moduleSources, "modules/authorization/authorization.module.ts");
  const observabilityModule = moduleSourceByName(moduleSources, "modules/observability/observability.module.ts");
  if (!installModule || !authorizationModule || !observabilityModule) {
    throw new Error("nedostaje jedan od owner feature modula za globalni HTTP policy");
  }
  const install = inspectModuleSource(installModule.source, installModule.file);
  const authorization = inspectModuleSource(authorizationModule.source, authorizationModule.file);
  const observability = inspectModuleSource(observabilityModule.source, observabilityModule.file);
  if (
    !install.providers.includes("InstallSetupService") ||
    !install.exports.includes("InstallSetupService") ||
    install.providers.includes("InstallSetupGuard")
  ) {
    throw new Error("InstallModule mora izvesti InstallSetupService, a guard mora biti centralno instanciran");
  }
  if (
    !authorization.providers.includes("AuthorizationContextLoader") ||
    !authorization.providers.includes("ReadOnlyModeConfigurationLoader") ||
    !authorization.exports.includes("AuthorizationContextLoader") ||
    !authorization.exports.includes("ReadOnlyModeConfigurationLoader") ||
    authorization.providers.includes("AdminReadOnlyInterceptor")
  ) {
    throw new Error("AuthorizationModule mora izvesti read-only zavisnosti, a interceptor mora biti centralno instanciran");
  }
  if (observability.providers.includes("HttpRequestExceptionFilter")) {
    throw new Error("ObservabilityModule ne smije vlasnički registrovati globalni exception filter");
  }
  const enhancerNames = expectedGlobalHttpProviders.map(({ implementation }) => implementation);
  const duplicateEnhancerOwners = [];
  for (const entry of moduleSources) {
    if (entry.file === globalHttpPolicySource) continue;
    const module = inspectModuleSource(entry.source, entry.file);
    for (const enhancerName of enhancerNames) {
      if (module.providers.includes(enhancerName)) {
        duplicateEnhancerOwners.push(`${enhancerName}:${entry.file}`);
      }
    }
  }
  if (duplicateEnhancerOwners.length > 0) {
    throw new Error(`global HTTP enhancer instance mora biti centralna; duplikati: ${duplicateEnhancerOwners.join(", ")}`);
  }
  const duplicateLimiterOwners = [];
  for (const entry of moduleSources) {
    if (entry.file === globalHttpPolicySource) continue;
    const module = inspectModuleSource(entry.source, entry.file);
    for (const provider of ["GlobalHttpRateLimiter", "GlobalHttpRateLimitMiddleware"]) {
      if (module.providers.includes(provider)) {
        duplicateLimiterOwners.push(`${provider}:${entry.file}`);
      }
    }
  }
  if (duplicateLimiterOwners.length > 0) {
    throw new Error(`globalni rate-limit provider mora biti centralan; duplikati: ${duplicateLimiterOwners.join(", ")}`);
  }

  const registeredElsewhere = [];
  for (const entry of moduleSources) {
    const references = findGlobalHttpProviderReferences(entry.source, entry.file);
    if (entry.file === globalHttpPolicySource) {
      const imported = new Set(references.imports);
      if (JSON.stringify([...imported].sort()) !== JSON.stringify([...globalHttpProviderTokens].sort())) {
        throw new Error(`${globalHttpPolicySource}: mora importovati tačno tri APP_* tokenta`);
      }
      continue;
    }
    if (references.imports.length > 0 || references.references.length > 0) {
      registeredElsewhere.push(entry.file);
    }
  }
  if (registeredElsewhere.length > 0) {
    throw new Error(`APP_GUARD/APP_INTERCEPTOR/APP_FILTER moraju biti vlasništvo centralnog modula; pronađeno u ${registeredElsewhere.join(", ")}`);
  }

  const appModule = rootModules.find((entry) => entry.module === "AppModule");
  const workerModule = rootModules.find((entry) => entry.module === "WorkerModule");
  if (!appModule || !workerModule) throw new Error("AppModule i WorkerModule moraju biti prisutni u wiring manifestu");
  if (!appModule.imports.includes("GlobalHttpPolicyModule")) {
    throw new Error("AppModule mora importovati GlobalHttpPolicyModule");
  }
  if (workerModule.imports.includes("GlobalHttpPolicyModule")) {
    throw new Error("WorkerModule ne smije importovati HTTP-only GlobalHttpPolicyModule");
  }
  return {
    ownerModule: central.module,
    source: globalHttpPolicySource,
    providers: manifest.map(({ order, tokenName, implementation }) => ({
      order,
      token: tokenName,
      useExisting: implementation,
    })),
  };
}

const routeClassifications = new Set(["authenticated", "public", "webhook", "worker"]);

function routeIdentity(route) {
  return `${route.controller}.${route.handler}`;
}

export function classifyRoutes(routes, policy) {
  return routes.map((route) => {
    const identity = routeIdentity(route);
    const override = policy.routes[identity];
    if (route.guardBoundary === "explicit") {
      if (override !== undefined) throw new Error(`guarded ruta ne smije imati public/webhook override: ${identity}`);
      const guards = [...route.classGuards, ...route.methodGuards];
      if (!guards.some((guard) => guard === "SessionAuthenticationGuard" || guard === "InstallWizardLockGuard")) {
        throw new Error(`ruta ima policy guard bez autentikacijske granice: ${identity}`);
      }
      return { ...route, classification: "authenticated", policyOwner: route.source?.split("/")[3] ?? "platform", policyProof: guards.join(", ") };
    }
    if (override === undefined) throw new Error(`HTTP ruta nije eksplicitno klasifikovana: ${identity}`);
    return { ...route, classification: override.classification, policyOwner: override.owner, policyProof: override.proof };
  });
}

const expectedHealthRouteContract = [
  { handler: "getHealth", method: "GET", path: "/health" },
  { handler: "getE2ETarget", method: "GET", path: "/health/e2e-target" },
  { handler: "getReadiness", method: "GET", path: "/health/ready" },
  { handler: "getWorker", method: "GET", path: "/health/worker" },
];

export function validatePublicHealthRouteContract(routes) {
  const healthRoutes = routes.filter((route) => route.controller === "HealthController");
  if (healthRoutes.length !== expectedHealthRouteContract.length) {
    throw new Error(
      `HealthController must expose exactly ${expectedHealthRouteContract.length} reviewed public routes`,
    );
  }
  for (const expected of expectedHealthRouteContract) {
    const route = healthRoutes.find((entry) => entry.handler === expected.handler);
    if (route === undefined) {
      throw new Error(`missing reviewed health route HealthController.${expected.handler}`);
    }
    if (
      route.method !== expected.method ||
      route.path !== expected.path ||
      route.classification !== "public" ||
      route.policyOwner !== "platform" ||
      route.classGuards.length !== 0 ||
      route.methodGuards.length !== 0
    ) {
      throw new Error(
        `HealthController.${expected.handler} must remain anonymous ${expected.method} ${expected.path} behind the central ingress limiter`,
      );
    }
  }
  return expectedHealthRouteContract.map((route) => ({
    controller: "HealthController",
    ...route,
    classification: "public",
    ingressPolicy: "GlobalHttpRateLimitMiddleware",
  }));
}

function validatePolicy(policy, routes, modules) {
  if (policy?.schemaVersion !== 1 || typeof policy.routes !== "object" || typeof policy.workers !== "object") {
    throw new Error("route policy registry nema podržan schemaVersion/routes/workers ugovor");
  }
  const routeIds = new Set(routes.map(routeIdentity));
  for (const [identity, entry] of Object.entries(policy.routes)) {
    if (!routeIds.has(identity)) throw new Error(`route policy override je stale: ${identity}`);
    if (!routeClassifications.has(entry.classification) || entry.classification === "authenticated" || entry.classification === "worker") {
      throw new Error(`route policy override ima nedozvoljenu HTTP klasifikaciju: ${identity}`);
    }
    if (!entry.owner?.trim() || !entry.proof?.trim()) throw new Error(`route policy override nema owner/proof: ${identity}`);
  }
  const workerModules = new Set(modules.filter((entry) => entry.module === "WorkerModule").map((entry) => entry.module));
  for (const [identity, entry] of Object.entries(policy.workers)) {
    if (!workerModules.has(identity)) throw new Error(`worker policy je stale: ${identity}`);
    if (entry.classification !== "worker" || !entry.owner?.trim() || !entry.proof?.trim()) {
      throw new Error(`worker policy nema worker/owner/proof ugovor: ${identity}`);
    }
  }
  for (const module of workerModules) if (policy.workers[module] === undefined) throw new Error(`worker nije klasifikovan: ${module}`);
}

export async function buildBackendWiringManifest(root, suppliedPolicy) {
  const sourceRoot = path.join(root, "backend/src");
  const mainSource = await readFile(path.join(sourceRoot, "main.ts"), "utf8");
  const apiHttpIngress = inspectApiHttpIngressSource(mainSource);
  const files = (await walk(sourceRoot))
    .filter((file) => file.endsWith(".controller.ts"))
    .sort();
  const routes = [];
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join("/");
    for (const route of inspectControllerSource(await readFile(file, "utf8"), relative)) {
      routes.push({ source: relative, ...route });
    }
  }
  routes.sort((left, right) => `${left.path}:${left.method}:${left.handler}`.localeCompare(`${right.path}:${right.method}:${right.handler}`));

  const modules = [];
  for (const relative of ["backend/src/app.module.ts", "backend/src/worker.module.ts"]) {
    modules.push({ source: relative, ...inspectModuleSource(await readFile(path.join(root, relative), "utf8"), relative) });
  }
  const moduleSources = (await walk(sourceRoot))
    .filter((file) => file.endsWith(".module.ts"))
    .sort();
  const parsedModuleSources = await Promise.all(moduleSources.map(async (file) => ({
    file: path.relative(root, file).split(path.sep).join("/"),
    source: await readFile(file, "utf8"),
  })));
  const centralSource = parsedModuleSources.find((entry) => entry.file === globalHttpPolicySource)?.source;
  if (centralSource === undefined) throw new Error(`${globalHttpPolicySource}: fajl nedostaje`);
  const globalHttpProviders = inspectGlobalHttpProviderContract({
    centralSource,
    moduleSources: parsedModuleSources,
    rootModules: modules,
  });
  const policy = suppliedPolicy ?? JSON.parse(await readFile(path.join(root, "backend/route-policy-overrides.json"), "utf8"));
  validatePolicy(policy, routes, modules);
  const classifiedRoutes = classifyRoutes(routes, policy);
  const publicHealthRoutes = validatePublicHealthRouteContract(classifiedRoutes);
  const classificationCounts = classifiedRoutes.reduce((counts, route) => {
    counts[route.classification] = (counts[route.classification] ?? 0) + 1;
    return counts;
  }, { worker: Object.keys(policy.workers).length });
  return {
    schemaVersion: 4,
    generatedFrom: "backend/src/**/*.controller.ts + explicit guards + backend/route-policy-overrides.json + main.ts HTTP ingress + app.module.ts + worker.module.ts + global-http-policy.module.ts",
    controllerFiles: files.length,
    routeCount: classifiedRoutes.length,
    classificationCounts,
    guardBoundaryCounts: classifiedRoutes.reduce((counts, route) => {
      counts[route.guardBoundary] = (counts[route.guardBoundary] ?? 0) + 1;
      return counts;
    }, {}),
    routes: classifiedRoutes,
    executionSurfaces: Object.entries(policy.workers).map(([module, entry]) => ({ module, ...entry })),
    apiHttpIngress,
    publicHealthRoutes,
    globalHttpProviders,
    modules,
  };
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const output = path.join(root, "docs/backend/backend-wiring-manifest.json");
  const manifest = await buildBackendWiringManifest(root);
  if (
    manifest.routeCount === 0 ||
    manifest.modules.length !== 2 ||
    manifest.globalHttpProviders.providers.length !== expectedGlobalHttpProviders.length ||
    manifest.publicHealthRoutes.length !== expectedHealthRouteContract.length ||
    manifest.apiHttpIngress.budgetAppliedBeforeListen !== true ||
    manifest.apiHttpIngress.rateLimiterBeforeBodyParsers !== true
  ) {
    throw new Error("wiring manifest je prazan ili nepotpun");
  }
  const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
  if (process.argv.includes("--write")) {
    await writeFile(output, serialized);
    console.log(`✓ backend wiring manifest zapisan: ${manifest.controllerFiles} controllera, ${manifest.routeCount} ruta`);
    return;
  }
  try {
    if ((await stat(output)).size === 0 || (await readFile(output, "utf8")) !== serialized) {
      throw new Error("backend wiring manifest nije sinhronizovan; pokreni npm run wiring:write");
    }
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("backend wiring manifest nedostaje; pokreni npm run wiring:write");
    throw error;
  }
  console.log(
    `✓ backend route policy: ${manifest.controllerFiles} controllera, ${manifest.routeCount} ruta, ` +
      `authenticated=${manifest.classificationCounts.authenticated ?? 0}, public=${manifest.classificationCounts.public ?? 0}, ` +
      `webhook=${manifest.classificationCounts.webhook ?? 0}, worker=${manifest.classificationCounts.worker ?? 0}, ` +
      `globalHttp=${manifest.globalHttpProviders.providers.length} (${manifest.globalHttpProviders.ownerModule})`,
  );
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Backend wiring provjera: PROBLEM — ${error.message}`);
    process.exit(1);
  });
}
