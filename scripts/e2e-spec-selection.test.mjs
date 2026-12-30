/*
  Guards for the path→spec map. A wrong map must cost time, never coverage, so the
  important assertions here are the fallbacks: an unknown path, a diff that would
  need more files than the fallback, and documentation alone.
*/
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import {
  alwaysRunSpecs,
  defaultSmokeSpecs,
  existingSpecNumbers,
  mappedSpecNumbers,
  maxMappedSpecs,
  moduleRuleExemptions,
  selectE2eSpecs,
} from './e2e-spec-selection.mjs';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** W2.38: fallback = smoke set + the specs that must never be skipped. */
const fallbackSpecs = [...new Set([...defaultSmokeSpecs, ...alwaysRunSpecs])].sort((left, right) =>
  left.localeCompare(right),
);

test('the default smoke set is the pre-2026-11-27 gate', () => {
  assert.deepEqual([...defaultSmokeSpecs], ['01', '02', '03', '15', '22', '54']);
});

test('RBAC code runs the RBAC browser spec plus one end-to-end canary', () => {
  const selection = selectE2eSpecs(['backend/src/modules/rbac/roles.service.ts']);
  assert.deepEqual(selection.specs, ['01', '38']);
  assert.equal(selection.fallback, false);
  assert.match(selection.reason, /rbac/);
});

test('authorization and principal-context changes use the same pair', () => {
  for (const file of [
    'backend/src/modules/authorization/evaluate-resource-policy.ts',
    'backend/src/common/principal-context/principal-context.loader.ts',
  ]) {
    assert.deepEqual(selectE2eSpecs([file]).specs, ['01', '38'], file);
  }
});

test('W9.19: observability config-snapshot changes select only support-bundle spec 64', () => {
  const selection = selectE2eSpecs([
    'backend/src/modules/observability/support-bundle-content-allowlist.ts',
    'backend/src/modules/observability/stream-support-bundle-config-snapshot.ts',
    'e2e/tests/64-support-bundle-recent-request-log.spec.ts',
  ]);
  assert.deepEqual(selection.specs, ['64']);
  assert.equal(selection.fallback, false);
});

test('W1.20: durable request-log storage and its migration run support-bundle E2E', () => {
  for (const file of [
    'backend/prisma/schema/ops.prisma',
    'backend/prisma/migrations/20280119120000_w120_recent_request_log/migration.sql',
    'backend/src/common/database/database-runtime-contract.ts',
    'ops/migrations/timeline-baseline.json',
  ]) {
    const selection = selectE2eSpecs([file]);
    assert.deepEqual(selection.specs, ['64']);
    assert.equal(selection.fallback, false);
  }
});

test('W1.16/W9.9: global HTTP and health-ingress policy changes run the security E2E smoke', () => {
  const selection = selectE2eSpecs([
    'backend/src/common/global-http-policy/global-http-rate-limit.middleware.ts',
  ]);
  assert.deepEqual(selection.specs, ['47']);
  assert.equal(selection.fallback, false);
});

test('login backoff helper changes retain the browser specs that use it', () => {
  const selection = selectE2eSpecs([
    'e2e/helpers/login-with-backoff.ts',
    'e2e/unit/login-with-backoff.spec.ts',
  ]);
  assert.deepEqual(selection.specs, ['43', '64']);
  assert.equal(selection.fallback, false);
});

test('W9.22: API client Origin override changes run the support-bundle E2E spec', () => {
  const selection = selectE2eSpecs([
    'e2e/helpers/api-client.ts',
    'e2e/tests/64-support-bundle-recent-request-log.spec.ts',
  ]);
  assert.deepEqual(selection.specs, ['64']);
  assert.equal(selection.fallback, false);
});

test('login rate-limit helper changes preserve their browser coverage alongside spec 47', () => {
  const selection = selectE2eSpecs([
    'e2e/helpers/login-with-backoff.ts',
    'e2e/unit/login-with-backoff.spec.ts',
    'e2e/tests/47-rate-limits-configurable.spec.ts',
    'e2e/tests/64-support-bundle-recent-request-log.spec.ts',
  ]);
  assert.deepEqual(selection.specs, ['43', '47', '64']);
  assert.equal(selection.fallback, false);
});

test('W1.16/W9.9: API ingress bootstrap, CORS and Node HTTP budget changes use the same security E2E smoke', () => {
  for (const file of [
    'backend/src/main.ts',
    'backend/src/main-shutdown-hooks.spec.ts',
    'backend/src/common/cors/configure-application-cors.ts',
    'backend/src/common/request-context/http-server-resource-budget.ts',
    'backend/src/common/request-context/http-server-resource-budget.spec.ts',
  ]) {
    const selection = selectE2eSpecs([file]);
    assert.deepEqual(selection.specs, file === 'backend/src/main.ts' ? ['47', '64'] : ['47']);
    assert.equal(selection.fallback, false);
  }
});

test('CI workflow-guard changes keep config ops spec 09 in the SHA-verified post-merge gate', () => {
  const selection = selectE2eSpecs(['scripts/check-workflows-yaml.test.mjs']);
  assert.deepEqual(selection.specs, ['09']);
  assert.equal(selection.fallback, false);
});

test('W1.16/W9.9: deployment, runtime validation, perf-smoke and harness changes retain the mapped ingress smoke', () => {
  for (const file of [
    '.env.example',
    'backend/.env.example',
    'backend/package.json',
    'backend/package-lock.json',
    'backend/src/common/config/validate-runtime-environment.ts',
    'backend/src/common/config/validate-runtime-environment.spec.ts',
    'backend/scripts/check-backend-wiring.mjs',
    'backend/scripts/check-backend-wiring.test.mjs',
    'backend/scripts/global-http-provider-fixtures.mjs',
    'backend/scripts/run-isolated-integration.mjs',
    'backend/scripts/run-isolated-integration.test.mjs',
    'backend/scripts/check-container-contract.mjs',
    'backend/scripts/check-container-contract.test.mjs',
    '.github/workflows/perf-smoke.yml',
    'perf/config.js',
    'perf/lib/http-helpers.js',
    'perf/lib/metrics.js',
    'perf/lib/scenarios.js',
    'perf/report.js',
    'perf/smoke.js',
    'perf/validate.js',
    'docker-compose.yml',
    'ops/redis-acl.line',
    'scripts/e2e-spec-selection.mjs',
    'scripts/e2e-spec-selection.test.mjs',
  ]) {
    const selection = selectE2eSpecs([file]);
    assert.deepEqual(selection.specs, ['47'], file);
    assert.equal(selection.fallback, false, file);
  }
});

test('ticket code runs create, routing and the unrouted workflow spec', () => {
  assert.deepEqual(selectE2eSpecs(['backend/src/modules/tickets/tickets.service.ts']).specs, [
    '01',
    '02',
    '15',
  ]);
});

test('approvals are narrower than tickets: the approvals spec wins', () => {
  assert.deepEqual(selectE2eSpecs(['backend/src/modules/tickets/approvals/ticket-approvals.service.ts']).specs, [
    '03',
  ]);
});

test('W2.37d: group, OU, directory-sync and audit-log code runs the lifecycle spec', () => {
  // Prije ovog pravila promjena u ovim modulima je padala na fallback smoke set
  // (`01,02,03,15,22,54`), koji ne dira ni brisanje grupe ni izmjenu OU — zato su
  // dva defekta iz W2.37c prošla kroz zeleni CI.
  assert.deepEqual(selectE2eSpecs(['backend/src/modules/groups/delete-group.ts']).specs, [
    '38',
    '63',
  ]);
  assert.deepEqual(
    selectE2eSpecs(['backend/src/modules/organizational-units/update-organizational-unit.ts']).specs,
    ['38', '63'],
  );
  assert.deepEqual(selectE2eSpecs(['backend/src/modules/directory-sync/manual-catalog.ts']).specs, [
    '63',
  ]);
  assert.deepEqual(selectE2eSpecs(['backend/src/modules/audit-log/audit-action-schema-registry.ts']).specs, [
    '01',
    '38',
    '63',
  ]);
  assert.deepEqual(
    selectE2eSpecs(['frontend/src/components/organizational-units/organizational-unit-tree-edit-form.tsx'])
      .specs,
    ['38', '63'],
  );
});

test('a changed spec always runs itself', () => {
  assert.deepEqual(selectE2eSpecs(['e2e/tests/54-dashboard.spec.ts']).specs, ['54']);
  assert.deepEqual(selectE2eSpecs(['e2e/tests/38-users-groups-rbac.spec.ts']).specs, ['38']);
});

test('an unmapped code path falls back to the full smoke set', () => {
  const selection = selectE2eSpecs(['backend/src/app.module.ts']);
  assert.deepEqual(selection.specs, fallbackSpecs);
  assert.equal(selection.fallback, true);
  assert.match(selection.reason, /unmatched/);
});

test('a wider-than-fallback union falls back instead of growing the gate', () => {
  const selection = selectE2eSpecs([
    'backend/src/modules/rbac/a.ts',
    'backend/src/modules/tickets/b.ts',
    'backend/src/modules/notifications/c.ts',
  ]);
  assert.ok(selection.specs.length > maxMappedSpecs);
  assert.deepEqual(selection.specs, fallbackSpecs);
  assert.equal(selection.fallback, true);
});

test('documentation alone selects nothing', () => {
  const selection = selectE2eSpecs(['docs/backend/audits/03-rbac.md', 'README.md']);
  assert.equal(selection.fallback, true);
  assert.match(selection.reason, /no mapped spec/);
});

test('every spec the map can select exists on disk', () => {
  const existing = existingSpecNumbers(repositoryRoot);
  for (const number of mappedSpecNumbers()) {
    assert.ok(existing.has(number), `spec ${number} does not exist under e2e/tests`);
  }
});

test('the fallback set exists on disk as well', () => {
  const existing = existingSpecNumbers(repositoryRoot);
  for (const number of fallbackSpecs) {
    assert.ok(existing.has(number), `fallback spec ${number} does not exist under e2e/tests`);
  }
});

test('W2.38: the lifecycle spec always runs, even when the diff is wide', () => {
  // Popravka brisanja grupe i izmjene OU mora se provjeriti i kada refaktor
  // dodirne mnogo modula i gate padne na fallback.
  assert.deepEqual([...alwaysRunSpecs], ['63']);
  const wide = selectE2eSpecs([
    'backend/src/modules/rbac/a.ts',
    'backend/src/modules/tickets/b.ts',
    'backend/src/modules/notifications/c.ts',
  ]);
  assert.ok(wide.specs.includes('63'));
  assert.ok(wide.specs.includes('01'));
});

test('W2.38: workflow and docs-mirror edits do not force the fallback', () => {
  assert.deepEqual(
    selectE2eSpecs(['.github/workflows/ci.yml', 'backend/src/modules/groups/delete-group.ts']).specs,
    ['38', '63'],
  );
  assert.deepEqual(
    selectE2eSpecs(['backend/content/docs/manifest.json', 'docs/backend/backend-wiring-manifest.json'])
      .fallback,
    true,
  );
});

/*
  W2.56a: the census. The map covered 13 of 61 specs, so 30 of 41 backend modules
  fell back to `01,02,03,15,22,54,63` — for `security` and `sla` a set that contains
  no spec touching the module. Seventeen closed packages (W2.23–24, W2.44–53, W2.56)
  ran a browser gate that could not observe them. These tests make that state
  impossible to return to: every module with routes is either mapped or exempted
  with a reason, and an exemption that stops being true fails the build.
*/
function backendModulesWithRoutes() {
  const manifest = JSON.parse(
    readFileSync(path.join(repositoryRoot, 'docs/backend/backend-wiring-manifest.json'), 'utf8'),
  );
  const modules = new Map();
  for (const route of manifest.routes) {
    const match = /^backend\/src\/modules\/([^/]+)\//.exec(route.source ?? '');
    if (match === null) continue;
    modules.set(match[1], (modules.get(match[1]) ?? 0) + 1);
  }
  return modules;
}

test('W2.56a: every backend module with routes is mapped or documented as exempt', () => {
  const modules = backendModulesWithRoutes();
  const exemptions = new Map(moduleRuleExemptions.map((entry) => [entry.module, entry]));
  const unmapped = [];
  for (const [module, routes] of modules) {
    // The real selector is asked, not a copy of its rules: `maxMappedSpecs` counts.
    const selection = selectE2eSpecs([`backend/src/modules/${module}/census.controller.ts`]);
    if (exemptions.has(module)) {
      assert.equal(
        selection.fallback,
        true,
        `${module} has a rule now — remove its exemption from moduleRuleExemptions`,
      );
      continue;
    }
    if (selection.fallback) unmapped.push(`${module} (${routes} routes)`);
  }
  assert.deepEqual(
    unmapped,
    [],
    'these modules fall back to the smoke set; add a rule or an exemption with a reason',
  );
});

test('W2.56a: no exemption is stale, and every one states a reason', () => {
  const modules = backendModulesWithRoutes();
  const allowedKinds = new Set([
    'separate-job',
    'infra',
    'separate-surface',
    'inactive-spec',
    'covered-indirectly',
    'no-spec-yet',
  ]);
  const seen = new Set();
  for (const entry of moduleRuleExemptions) {
    assert.ok(typeof entry.reason === 'string' && entry.reason.trim().length > 20, entry.module);
    assert.ok(allowedKinds.has(entry.kind), `${entry.module}: unknown kind ${entry.kind}`);
    assert.ok(modules.has(entry.module), `${entry.module} has no routes — drop the exemption`);
    assert.equal(seen.has(entry.module), false, `${entry.module} is listed twice`);
    seen.add(entry.module);
  }
});

test('W2.56a: the modules behind the 17 unverified packages are mapped now', () => {
  const cases = new Map([
    ['backend/src/modules/users/users.controller.ts', ['38', '41']],
    ['backend/src/modules/security/security.controller.ts', ['37', '47']],
    ['backend/src/modules/reports/reports.controller.ts', ['12', '17', '18', '55']],
    ['backend/src/modules/sla/sla-compliance.controller.ts', ['07', '42', '50']],
    ['backend/src/modules/problems/problems.controller.ts', ['29', '30']],
    ['backend/src/modules/changes/changes.controller.ts', ['31', '32']],
  ]);
  for (const [file, expected] of cases) {
    const selection = selectE2eSpecs([file]);
    assert.deepEqual(selection.specs, expected, file);
    assert.equal(selection.fallback, false, file);
  }
});

test('W2.56a: the install wizard specs stay out of the shared job', () => {
  // 51/52/53 must never be selected here: the shared job refuses them by number,
  // and the wizard job owns them. `install` must therefore fall back, not map.
  for (const number of ['51', '52', '53']) {
    assert.equal(mappedSpecNumbers().has(number), false, `spec ${number} must not be mapped`);
  }
  assert.equal(selectE2eSpecs(['backend/src/modules/install/install.controller.ts']).fallback, true);
});

test('W2.56a: a module change does not drag the whole fallback set in', () => {
  const selection = selectE2eSpecs([
    'backend/src/modules/users/users.service.ts',
    'backend/src/modules/security/bulk-password-reset.service.ts',
  ]);
  assert.deepEqual(selection.specs, ['37', '38', '41', '47']);
  assert.equal(selection.fallback, false);
});
