import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  collectCoverage,
  criticalRoutes,
  evaluate,
  hasSuccessfulCall,
  routePattern,
} from "./check-route-test-coverage.mjs";

const manifest = (routes) => ({
  routes: routes.map(([method, routePath]) => ({
    method,
    path: routePath,
    controller: "FixtureController",
  })),
});

function fixture(routes, sources) {
  const root = mkdtempSync(path.join(tmpdir(), "route-coverage-"));
  mkdirSync(path.join(root, "docs/backend"), { recursive: true });
  writeFileSync(
    path.join(root, "docs/backend/backend-wiring-manifest.json"),
    JSON.stringify(manifest(routes)),
  );
  const sourceList = Object.entries(sources).map(([file, source]) => ({ file, source }));
  const coverage = collectCoverage(root, { sources: sourceList });
  return { root, coverage, sourceList };
}

test('routePattern matches template literals and literal parameters', () => {
  assert.equal(routePattern("/groups/:groupId").test("/groups/${group.id}"), true);
  assert.equal(routePattern("/groups/:groupId").test("/groups/abc-123"), true);
  assert.equal(routePattern("/groups/:groupId").test("/groups"), false);
  assert.equal(
    routePattern("/organizational-units/:organizationalUnitId").test(
      "/organizational-units/0b7c",
    ),
    true,
  );
});

test('a requestJson call proves success, a cleanup catch does not', () => {
  const sources = [
    {
      file: "e2e/tests/x.spec.ts",
      source: "const group = await admin.requestJson<Group>('/groups', { method: 'POST' });",
    },
    {
      file: "e2e/tests/y.spec.ts",
      source:
        "await admin.request(`/groups/${groupId}`, { method: 'DELETE' }).catch(() => undefined);",
    },
  ];
  assert.equal(hasSuccessfulCall(sources, "/groups"), true);
  assert.equal(hasSuccessfulCall(sources, "/groups/:groupId"), false);
});

test('a 403 assertion is not coverage of the route body', () => {
  const sources = [
    {
      file: "e2e/tests/rbac.spec.ts",
      source:
        "const response = await viewer.requestJson('/groups/${group.id}', { method: 'DELETE' });\n" +
        "expect(response.status).toBe(403);",
    },
  ];
  assert.equal(hasSuccessfulCall(sources, "/groups/:groupId"), false);
});

test('a 204 assertion after plain request() counts as coverage', () => {
  const sources = [
    {
      file: "e2e/tests/63-groups-ou-lifecycle.spec.ts",
      source:
        "const deleted = await admin.request(`/groups/${group.id}`, { method: 'DELETE' });\n" +
        "expect(deleted.status).toBe(204);",
    },
  ];
  assert.equal(hasSuccessfulCall(sources, "/groups/:groupId"), true);
});

test('only mutating routes are measured', () => {
  const { root, coverage } = fixture(
    [
      ["GET", "/groups"],
      ["POST", "/groups"],
    ],
    {},
  );
  try {
    assert.deepEqual(coverage.routes, ["POST /groups"]);
    assert.deepEqual(coverage.uncovered, ["POST /groups"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('evaluate accepts holes that are in the baseline and flags new ones', () => {
  const baseline = { maxUncovered: 2, uncovered: ["POST /legacy"] };
  assert.deepEqual(evaluate({ baseline, uncovered: ["POST /legacy"] }), []);
  const violations = evaluate({ baseline, uncovered: ["POST /legacy", "POST /fresh"] });
  assert.equal(violations.length, 1);
  assert.match(violations[0], /nova ruta bez testa/);
  assert.match(violations[0], /POST \/fresh/);
});

test('evaluate refuses to let the baseline excuse a critical route', () => {
  const critical = criticalRoutes[1];
  const baseline = { maxUncovered: 1, uncovered: [critical] };
  const violations = evaluate({ baseline, uncovered: [critical] });
  assert.equal(violations.length, 1);
  assert.match(violations[0], /kritična ruta/);
});

test('evaluate fails when the number of holes grows beyond the baseline cap', () => {
  const baseline = { maxUncovered: 1, uncovered: ["POST /legacy"] };
  const violations = evaluate({
    baseline,
    uncovered: ["POST /legacy", "DELETE /another"],
  });
  assert.ok(violations.some((violation) => /porastao/u.test(violation)));
});

test('the checked-in baseline never exceeds its own cap', () => {
  // `node --test` se u CI-ju pokreće iz `frontend/`, pa se putanja ne smije
  // vezati na cwd.
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const baseline = JSON.parse(
    readFileSync(path.join(repoRoot, "scripts/route-test-coverage.baseline.json"), "utf8"),
  );
  assert.ok(baseline.uncovered.length <= baseline.maxUncovered);
  for (const key of criticalRoutes) {
    assert.ok(
      !baseline.uncovered.includes(key),
      `${key} ne smije biti u baseline-u — kritične rute moraju imati test`,
    );
  }
});
