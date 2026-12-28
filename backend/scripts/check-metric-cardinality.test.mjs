import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectMetricCardinality, loadMetricCardinalityContract } from './check-metric-cardinality.mjs';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = path.resolve(backendRoot, '..');
const manifest = JSON.parse(
  readFileSync(path.join(repositoryRoot, 'docs/backend/backend-wiring-manifest.json'), 'utf8'),
);
const contract = loadMetricCardinalityContract();

function manifestWithPaths(paths, method = 'GET') {
  return {
    routeCount: paths.length,
    routes: paths.map((routePath) => ({ path: routePath, method })),
  };
}

test('the generated route manifest fits the central metric cardinality budget', () => {
  const result = inspectMetricCardinality(manifest, contract);
  assert.deepEqual(result.errors, []);
  assert.equal(result.uniqueRouteCount, 516); // includes W1.17 target attestation and W9.18 support-bundle routes
  assert.equal(result.routeLabels, 517); // route templates + unmatched fallback
  assert.equal(result.httpSeries, 36_864);
  assert.equal(result.redisMetricKeys, 1_754);
  assert.equal(result.healthProbeSeries, 512);
  assert.equal(result.healthProbeSeries <= contract.metricCardinalityBudget.healthProbeSeries, true);
});

test('the route-label limit reserves one slot for unmatched requests', () => {
  const maximumTemplates = contract.metricCardinalityBudget.httpRouteLabels - 1;
  const paths = Array.from({ length: maximumTemplates }, (_, index) => `/route-${index}`);
  assert.deepEqual(inspectMetricCardinality(manifestWithPaths(paths), contract).errors, []);

  const overBudget = [...paths, `/route-${maximumTemplates}`];
  assert.match(
    inspectMetricCardinality(manifestWithPaths(overBudget), contract).errors.join('\n'),
    /route labels .* exceed budget/u,
  );
});

test('the gate rejects literal IDs, non-canonical paths, route-count drift and unbudgeted methods', () => {
  const result = inspectMetricCardinality(
    manifestWithPaths(['/tickets/123456', '/reports/550e8400-e29b-41d4-a716-446655440000', '/bad?token=x'], 'CONNECT'),
    contract,
  );
  assert.match(result.errors.join('\n'), /literal UUID\/numeric id/u);
  assert.match(result.errors.join('\n'), /not a bounded canonical template/u);
  assert.match(result.errors.join('\n'), /unbudgeted HTTP method CONNECT/u);

  const mismatchedCount = inspectMetricCardinality(
    { routeCount: 2, routes: [{ path: '/tickets', method: 'GET' }] },
    contract,
  );
  assert.match(mismatchedCount.errors.join('\n'), /routeCount=2 but routes.length=1/u);
});
