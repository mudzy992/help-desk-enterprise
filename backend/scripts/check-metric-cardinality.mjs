#!/usr/bin/env node
/* global console */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import ts from 'typescript';
import { fileURLToPath, pathToFileURL } from 'node:url';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = path.resolve(backendRoot, '..');
const contractPath = path.join(
  backendRoot,
  'src/common/observability/metric-cardinality.contract.ts',
);
const routeManifestPath = path.join(repositoryRoot, 'docs/backend/backend-wiring-manifest.json');

/** Load the source TypeScript contract so runtime code and CI use identical budgets. */
export function loadMetricCardinalityContract(sourcePath = contractPath) {
  const source = readFileSync(sourcePath, 'utf8');
  const javascript = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const loaded = { exports: {} };
  new Function('exports', 'module', javascript)(loaded.exports, loaded);
  return loaded.exports;
}

export function inspectMetricCardinality(manifest, contract = loadMetricCardinalityContract()) {
  const errors = [];
  const routes = manifest?.routes;
  if (!Array.isArray(routes)) {
    return { errors: ['wiring manifest has no routes array'], uniqueRouteCount: 0, httpSeries: 0, redisMetricKeys: 0 };
  }
  if (manifest.routeCount !== routes.length) {
    errors.push(`routeCount=${manifest.routeCount} but routes.length=${routes.length}`);
  }

  const uniquePaths = new Set();
  const allowedMethods = contract.metricLabelValues.httpMethods.filter((method) => method !== 'OTHER');
  for (const [index, route] of routes.entries()) {
    const routePath = route?.path;
    if (typeof routePath !== 'string') {
      errors.push(`route[${index}] has no string path`);
      continue;
    }
    uniquePaths.add(routePath);
    if (!isCanonicalRouteTemplate(routePath, contract.metricCardinalityBudget.maximumRouteTemplateLength)) {
      errors.push(`route[${index}] is not a bounded canonical template: ${routePath}`);
    }
    if (routePath.split('/').some(isLiteralIdentifierSegment)) {
      errors.push(`route[${index}] contains a literal UUID/numeric id segment: ${routePath}`);
    }
    if (!allowedMethods.includes(route.method)) {
      errors.push(`route[${index}] has unbudgeted HTTP method ${String(route.method)}`);
    }
  }

  const routeLabels = uniquePaths.size + 1; // reserve the runtime unmatched fallback
  if (routeLabels > contract.metricCardinalityBudget.httpRouteLabels) {
    errors.push(
      `route labels ${routeLabels} (including fallback) exceed budget ${contract.metricCardinalityBudget.httpRouteLabels}`,
    );
  }
  const httpSeries =
    contract.metricCardinalityBudget.httpRouteLabels *
    contract.metricLabelValues.httpMethods.length *
    contract.metricLabelValues.httpStatusClasses.length;
  if (httpSeries > contract.metricCardinalityBudget.httpSeries) {
    errors.push(
      `HTTP series ceiling ${httpSeries} exceeds budget ${contract.metricCardinalityBudget.httpSeries}`,
    );
  }

  const redisMetricKeys = contract.totalEstimatedRedisMetricKeys();
  if (redisMetricKeys > contract.metricCardinalityBudget.redisMetricKeys) {
    errors.push(
      `time-bucketed Redis metric keys ${redisMetricKeys} exceed budget ${contract.metricCardinalityBudget.redisMetricKeys}`,
    );
  }
  const healthProbeSeries = contract.estimateHealthProbeSeriesCardinality();
  if (healthProbeSeries > contract.metricCardinalityBudget.healthProbeSeries) {
    errors.push(
      `process-local health probe series ${healthProbeSeries} exceed budget ${contract.metricCardinalityBudget.healthProbeSeries}`,
    );
  }

  for (const [sourcePath, requiredToken] of centralWiringChecks) {
    const absolutePath = path.join(repositoryRoot, sourcePath);
    const source = readFileSync(absolutePath, 'utf8');
    if (!source.includes(requiredToken)) {
      errors.push(`${sourcePath} is not wired to the central contract (${requiredToken})`);
    }
  }

  return { errors, uniqueRouteCount: uniquePaths.size, routeLabels, httpSeries, redisMetricKeys, healthProbeSeries };
}

const centralWiringChecks = [
  ['backend/src/modules/authentication/security/login-security-metrics.service.ts', 'metricLabelValues.loginSecurityEvents'],
  ['backend/src/modules/assets/asset-operations-metrics.ts', 'metricLabelValues.assetOperationsEvents'],
  ['backend/src/modules/websocket/websocket-emit-counter.ts', 'metricLabelValues.websocketEmitRoomKinds'],
  ['backend/src/modules/websocket/websocket-room-setup-counter.ts', 'metricLabelValues.websocketRoomSetupFailureKinds'],
  ['backend/src/common/request-context/request-metrics.middleware.ts', 'normalizeHttpRouteLabel'],
  ['backend/src/modules/health/health-probe-telemetry.ts', 'metricLabelValues.healthProbeNames'],
  ['backend/src/modules/ops-health/http-metrics.service.ts', 'normalizeHttpRouteLabel'],
  ['backend/src/modules/ops-health/ops-state.store.ts', 'metricRetentionSeconds'],
  ['backend/src/modules/ops-health/http-metrics.service.ts', 'eventLoopGaugeTtlSeconds'],
  ['backend/src/modules/ops-health/websocket-metrics.service.ts', 'websocketCounterTtlSeconds'],
  ['backend/src/modules/changes/change-downtime-drift-metrics.ts', 'metricRetentionSeconds.changeDowntimeDrift'],
];

function isCanonicalRouteTemplate(routePath, maximumLength) {
  if (
    routePath.length === 0 ||
    routePath.length > maximumLength ||
    !routePath.startsWith('/') ||
    routePath.includes('//') ||
    (routePath.length > 1 && routePath.endsWith('/')) ||
    hasUnsafeRouteCharacters(routePath)
  ) {
    return false;
  }
  return true;
}


function hasUnsafeRouteCharacters(routePath) {
  return Array.from(routePath).some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return (
      character === '?' ||
      character === '#' ||
      codePoint === 0x5c ||
      codePoint <= 0x20 ||
      codePoint === 0x7f
    );
  });
}

function isLiteralIdentifierSegment(segment) {
  return (
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(segment) ||
    /^\d+$/u.test(segment)
  );
}

function main() {
  const manifest = JSON.parse(readFileSync(routeManifestPath, 'utf8'));
  const result = inspectMetricCardinality(manifest);
  if (result.errors.length > 0) {
    for (const error of result.errors) console.error(`[metric-cardinality] ${error}`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `[metric-cardinality] routes=${result.uniqueRouteCount}+fallback=${result.routeLabels}/${loadMetricCardinalityContract().metricCardinalityBudget.httpRouteLabels}; ` +
      `http-series=${result.httpSeries}/${loadMetricCardinalityContract().metricCardinalityBudget.httpSeries}; ` +
      `redis-keys=${result.redisMetricKeys}/${loadMetricCardinalityContract().metricCardinalityBudget.redisMetricKeys}; ` +
      `health-probe-series=${result.healthProbeSeries}/${loadMetricCardinalityContract().metricCardinalityBudget.healthProbeSeries}`,
  );
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main();
}
