import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { findWorkflowProblems } from "./check-workflows-yaml.mjs";
import { classifyPath } from "./ci-change-scope.mjs";

const workflowPath = new URL("../.github/workflows/ci.yml", import.meta.url);
const perfWorkflowPath = new URL(
  "../.github/workflows/perf-smoke.yml",
  import.meta.url,
);

/** Blok jednog joba: od `  ime:` do sljedećeg ključa na istom uvlačenju. */
function readJob(workflow, name) {
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => line === `  ${name}:`);
  assert.notEqual(start, -1, `${name} job postoji`);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^ {2}[a-z][a-z0-9-]*:$/.test(lines[index])) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

/**
 * `if: >-` je blok skalar; GitHub ga vidi kao jedan red. Bez `>` bi dvotočka u
 * uslovu razbila YAML, pa se uslov drži na više redova — a ovdje se sklapa
 * nazad, jer se upravo taj sklopljeni izraz provjerava.
 */
function readJobCondition(workflow, name) {
  const job = readJob(workflow, name);
  const conditionStart = job.indexOf("    if: >-");
  const conditionEnd = job.indexOf("    needs:", conditionStart);
  assert.notEqual(conditionStart, -1, `${name} job ima uslov`);
  assert.notEqual(conditionEnd, -1, `${name} uslov završava prije needs`);
  return job
    .slice(conditionStart, conditionEnd)
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .join(" ")
    .trim();
}

// The real failure this guard exists for: GitHub refused the whole file with
// ".github/workflows/ci.yml#L73 — You have an error in your yaml syntax".
test("hvata dvotočku u neukotvljenoj vrijednosti koraka", () => {
  const source = [
    "jobs:",
    "  frontend:",
    "    steps:",
    "      - name: Check the ticket-list page size (val 1 regresija: pageSize 100)",
    "        run: node ../scripts/check-ticket-list-page-size.mjs",
  ].join("\n");
  assert.deepEqual(findWorkflowProblems(source, "ci.yml"), [
    "ci.yml:4 neukotvljena vrijednost sadrži dvotočku — stavi je pod navodnike: name: Check the ticket-list page size (val 1 regresija: pageSize 100)",
  ]);
});

test("hvata i vrijednost koja završava dvotočkom i tab u uvlačenju", () => {
  assert.equal(findWorkflowProblems("name: CI:").length, 1);
  assert.equal(findWorkflowProblems("jobs:\n\tfrontend:").length, 1);
});

test("propušta ispravne oblike: navodnici, URL, blok skalar, komentar, lista", () => {
  const source = [
    "name: CI",
    "on:",
    "  push:",
    "    branches: [main, master]",
    "jobs:",
    "  build:",
    "    name: Backend build + test",
    "    steps:",
    "      - run: npm ci",
    "      - run: npm test -- --ci --coverage=false",
    '      - name: "Korak: sa dvotočkom"',
    "        run: node script.mjs",
    "      - name: Bez problema (Paket 4.1 §7a)",
    "        run: |",
    '          echo "Note: ovo je sadržaj blok skalara"',
    "          node -e \"console.log('a: b')\"",
    "      # komentar: sa dvotočkom",
    "      - uses: actions/checkout@v4",
    "      - run: curl https://example.com/api",
  ].join("\n");
  assert.deepEqual(findWorkflowProblems(source), []);
});

test("backend findings dokumenti pokreću code i docs gateove", () => {
  // 2026-11-27: the classification moved out of the workflow into
  // `scripts/ci-change-scope.mjs`, so the guarantee is asserted on the rule that
  // runs, not on a bash `case` literal — and the job must still call it.
  const workflow = readFileSync(workflowPath, "utf8");
  assert.ok(workflow.includes("node scripts/ci-change-scope.mjs"));
  for (const file of [
    "docs/backend/BACKEND-FINDINGS-REGISTER.md",
    "docs/backend/backend-findings-plan.json",
    "docs/backend/audits/03-rbac.md",
  ]) {
    assert.deepEqual(classifyPath(file), { code: true, docs: true }, file);
  }
  assert.deepEqual(classifyPath("docs/backend/implementation/369.md"), {
    code: false,
    docs: true,
  });
});

// Package-level work uses targeted E2E by workflow_dispatch; full E2E is reserved
// for segment closeout (empty `specs`) and the nightly run. Since 2026-12-01 (§16)
// a push to `master` also runs the browser — the **mapped** specs, and only after
// `/health` names the merged commit. Spec 09 exercises the shared deployment, not
// a PR preview, so changes that select 09 defer browser execution to that verified
// post-merge run. Dispatch with `install_spec` remains isolated from the ordinary
// E2E job because its global setup would finish the wizard.
test("CI odgađa deployment-dependent specs 09 and 64 do post-merge provjere SHA-a", () => {
  const workflow = readFileSync(workflowPath, "utf8");

  assert.equal(
    readJobCondition(workflow, "e2e"),
    "!cancelled() && inputs.integration_only != true && " +
      "inputs.specs != 'disable-email-channel' && " +
      "inputs.specs != 'repair-appsetting-index-4df52bff0f6b9e11' && " +
      "( (github.event_name == 'pull_request' && needs.changes.outputs.code == 'true' && " +
      "!contains(format(',{0},', needs.changes.outputs.e2e_specs), ',09,') && " +
      "!contains(format(',{0},', needs.changes.outputs.e2e_specs), ',64,')) || " +
      "(github.event_name == 'push' && github.ref == 'refs/heads/master' && " +
      "needs.changes.outputs.code == 'true') || " +
      "github.event_name == 'schedule' || " +
      "(github.event_name == 'workflow_dispatch' && inputs.install_spec == '' && " +
      // W3.94: a settings-inventory dispatch is a database read, not a browser
      // pass — the same exclusion the service-form inventory already has.
      "inputs.service_form_pattern_audit != true && " +
      "inputs.settings_secret_inventory != true) ) && " +
      "( inputs.skip_gates == true || " +
      "(needs.backend.result == 'success' && needs.frontend.result == 'success') )",
  );

  // The deploy check must exist, must be limited to `master`, and must run before
  // Preflight: during the rebuild the stack is often down, and Preflight gives up
  // after 120 s exactly then.
  const waitStep = "node ../scripts/wait-for-deployed-revision.mjs";
  const waitAt = workflow.indexOf(waitStep);
  assert.notEqual(waitAt, -1, "the post-merge gate must wait for the deployed revision");
  assert.match(
    workflow,
    /- name: Wait for the merged revision to be deployed\n\s+if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/master'/,
  );
  assert.ok(waitAt < workflow.indexOf("Preflight — variables, secrets and stack reachability"));
});

test("manual service-form inventory is confirmed, read-only and isolated from E2E", () => {
  const workflow = readFileSync(workflowPath, "utf8");
  const audit = readJob(workflow, "service-form-audit");
  const e2e = readJobCondition(workflow, "e2e");
  const wizard = readJobCondition(workflow, "e2e-install-wizard");
  const gate = readJob(workflow, "gate");

  assert.equal(
    readJobCondition(workflow, "service-form-audit"),
    "inputs.integration_only != true && github.event_name == 'workflow_dispatch' && inputs.service_form_pattern_audit == true",
  );
  assert.ok(audit.includes("inputs.confirm_e2e_database_read_only"));
  assert.ok(audit.includes("vars.E2E_DATABASE_URL"));
  assert.ok(audit.includes("secrets.E2E_DATABASE_URL"));
  assert.ok(audit.includes("CLI_ENVIRONMENT: ${{ inputs.e2e_database_environment }}"));
  assert.ok(audit.includes("DEPLOYMENT_ENV: ${{ inputs.e2e_database_environment }}"));
  assert.ok(audit.includes("npm run service-forms:patterns:audit"));
  assert.ok(audit.includes("RUNNER_TEMP/service-form-pattern-inventory.json"));
  assert.ok(
    audit.includes("byStatus") && audit.includes("pattern.classification"),
  );
  assert.ok(
    !audit.includes("patternSha256") && !audit.includes("upload-artifact"),
  );
  assert.ok(!audit.includes("npm run db:migrate"));
  assert.ok(e2e.includes("inputs.service_form_pattern_audit != true"));
  assert.ok(wizard.includes("inputs.service_form_pattern_audit != true"));
  assert.ok(gate.includes("service-form-audit"));
  assert.ok(gate.includes("needs['service-form-audit'].result"));
});

test("W1.17 settings-secret runner repair is target-bound and uses an audited operator", () => {
  const workflow = readFileSync(workflowPath, "utf8");
  const inventory = readJob(workflow, "settings-secret-inventory");
  assert.ok(readJobCondition(workflow, "settings-secret-inventory").includes("inputs.integration_only != true"));
  assert.ok(inventory.includes("CLI_ENVIRONMENT: ${{ inputs.e2e_database_environment }}"));
  assert.ok(inventory.includes("DEPLOYMENT_ENV: ${{ inputs.e2e_database_environment }}"));
  assert.ok(inventory.includes("CLI_OPERATOR: ${{ inputs.settings_secret_inventory_operator }}"));
  assert.ok(inventory.includes("TARGET_CONFIRMATION: ${{ inputs.settings_secret_inventory_target_confirmation }}"));
  assert.ok(workflow.includes("settings-secret-inventory@<environment>:<fingerprint>"));
  assert.ok(inventory.includes("--confirm \"$TARGET_CONFIRMATION\""));
  assert.ok(inventory.includes("This runner-side repair is disabled for production targets"));
  assert.ok(inventory.includes("node dist/src/cli/settings-secret-inventory.js"));
  assert.ok(!inventory.includes("docker exec"));
});

// Zajedno se ne smiju pokrenuti: obični E2E bi kroz API završio instalaciju koju
// wizard spec (51/52) prolazi kroz UI, pa bi oba speca pala na `isCompleted`.
test("Perf smoke push je ograničen na BA-10 runtime/perf kod na aktivnoj grani", () => {
  const workflow = readFileSync(perfWorkflowPath, "utf8");
  const triggers = workflow.slice(
    workflow.indexOf("on:"),
    workflow.indexOf("\nconcurrency:"),
  );
  assert.ok(triggers.includes("  pull_request:"));
  assert.ok(triggers.includes("  workflow_dispatch:"));

  const pushStart = triggers.indexOf("  push:");
  const pullRequestStart = triggers.indexOf("  pull_request:", pushStart);
  assert.notEqual(pushStart, -1, "BA-10 closeout zahtijeva push Perf smoke");
  assert.notEqual(
    pullRequestStart,
    -1,
    "push filter završava prije pull_request",
  );
  const push = triggers.slice(pushStart, pullRequestStart);
  assert.ok(push.includes("arena/864951a6-help-desk-enterprise"));
  assert.ok(push.includes('"backend/src/modules/service-catalog/**"'));
  assert.ok(push.includes('"perf/smoke.js"'));
  assert.ok(!push.includes('"docs/backend/audits/15-service-catalog.md"'));
  assert.ok(!push.includes('"PERF_BUDGETS.md"'));
});

test("install-wizard dispatch povlači obični E2E, a zaseban posao traži spec", () => {
  const workflow = readFileSync(workflowPath, "utf8");
  const wizard = readJobCondition(workflow, "e2e-install-wizard");
  const e2e = readJobCondition(workflow, "e2e");

  // Wizard posao se ne pokreće bez izabranog speca i bez zelenih buildova.
  assert.ok(
    wizard.includes("github.event_name == 'workflow_dispatch'") &&
      wizard.includes("inputs.install_spec != ''") &&
      wizard.includes("needs.backend.result == 'success'") &&
      wizard.includes("needs.frontend.result == 'success'"),
    `neočekivan uslov wizard posla: ${wizard}`,
  );
  // `skip_gates` (default uključen za ručni dispatch) preskače backend i frontend —
  // i tada oba E2E posla moraju prihvatiti preskočene gateove, inače se wizard
  // posao nikad ne pokrene iako su mu zavisnosti „skipped“.
  assert.ok(
    readJobCondition(workflow, "e2e-install-wizard").includes(
      "inputs.skip_gates == true",
    ) && e2e.includes("inputs.skip_gates == true"),
    "oba E2E posla moraju imati `skip_gates` izlaz",
  );
  for (const gated of ["backend", "frontend"]) {
    assert.ok(
      readJob(workflow, gated).includes("inputs.skip_gates != true"),
      `${gated} se mora preskočiti kad je skip_gates uključen`,
    );
  }
  // Stvarna regresija (2026-10-16): dispatch je preskočio backend i frontend, a GitHub je
  // onda preskočio i oba E2E posla — njihov sopstveni `if` je bio tačan, ali bez status
  // funkcije zavisnost koja je `skipped` vuče i zavisni posao u `skipped`.
  for (const [name, condition] of [
    ["e2e", e2e],
    ["e2e-install-wizard", wizard],
  ]) {
    assert.ok(
      condition.startsWith("!cancelled() &&"),
      `${name} mora početi sa !cancelled(): ${condition}`,
    );
  }
  const inputs = workflow.slice(
    workflow.indexOf("  workflow_dispatch:"),
    workflow.indexOf("concurrency:"),
  );
  assert.ok(
    inputs.includes("skip_gates:") && inputs.includes("default: true"),
    "skip_gates je dispatch input sa zadanim `true`",
  );
  // I obrnuto: čim je spec izabran, obični E2E staje.
  assert.ok(
    e2e.includes("inputs.install_spec == ''"),
    `obični E2E nema izuzetak za wizard dispatch: ${e2e}`,
  );
  assert.notEqual(
    workflow.indexOf("  e2e-install-wizard:"),
    -1,
    "wizard posao je i dalje u workflowu",
  );
});

test("backend job zaključava route manifest i izvršava API/worker wiring suiteove", () => {
  const workflow = readFileSync(workflowPath, "utf8");
  const backend = readJob(workflow, "backend");
  assert.ok(backend.includes("npm run wiring:check"));
  assert.ok(backend.includes("npm run wiring:test"));
  assert.ok(backend.includes("npm run test:wiring"));
  assert.ok(
    backend.indexOf("npm run wiring:check") < backend.indexOf("npm run build"),
    "stale manifest mora pasti prije builda",
  );
});

test("E2E poslovi dijele jednu concurrency grupu (zajednički stack)", () => {
  const workflow = readFileSync(workflowPath, "utf8");
  const e2e = readJob(workflow, "e2e");
  const install = readJob(workflow, "e2e-install-wizard");
  for (const [name, job] of [
    ["e2e", e2e],
    ["e2e-install-wizard", install],
  ]) {
    assert.ok(job.includes("group: e2e-shared-stack"), `${name}: dijeli stack sa ostalim runovima`);
    assert.ok(job.includes("cancel-in-progress: false"), `${name}: nightly se ne otkazuje`);
  }
});

test("backend job dokazuje offline build i authorization suiteove bez downloada", () => {
  const backend = readJob(readFileSync(workflowPath, "utf8"), "backend");
  assert.ok(backend.includes("npm run db:ensure-generated:test"));
  assert.ok(backend.includes("PRISMA_ENGINES_MIRROR: http://127.0.0.1:9"));
  assert.ok(
    backend.includes("npm test -- --runInBand src/modules/authorization"),
    "W2.28: authorization modul mora biti dokazan na obrisanom klijentu",
  );
  assert.ok(
    backend.indexOf("rm -rf src/generated/prisma") <
      backend.indexOf("npm test -- --runInBand src/modules/authorization"),
    "klijent mora biti obrisan prije nego što suiteovi krenu",
  );
});

test("backend container job gradi image, izvršava runtime probe i ulazi u gate", () => {
  const workflow = readFileSync(workflowPath, "utf8");
  const container = readJob(workflow, "container");
  const gate = readJob(workflow, "gate");
  assert.ok(container.includes("npm run container:check"));
  assert.ok(container.includes("docker compose config --quiet"));
  assert.ok(container.includes("docker build --pull"));
  assert.ok(container.includes("npm audit --omit=dev --audit-level=high"));
  assert.ok(
    container.includes(
      "anchore/sbom-action@66cbf4bc1f1c0d2edc94016e65bc221b6bb0ad6c",
    ),
  );
  assert.ok(
    container.includes(
      "anchore/scan-action@27805bf3b4e84b4a5c980df22ed233c00390a439",
    ),
  );
  assert.ok(
    container.includes(
      "actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8",
    ),
  );
  assert.ok(container.includes("severity-cutoff: high"));
  assert.ok(container.includes("only-fixed: true"));
  assert.ok(container.includes("npm run container:runtime:test"));
  assert.ok(gate.includes("container"));
  assert.ok(gate.includes("needs.container.result"));
});

test("backend integration job ima disposable PostgreSQL/Redis i ulazi u završni gate", () => {
  const workflow = readFileSync(workflowPath, "utf8");
  const integration = readJob(workflow, "backend-integration");
  const gate = readJob(workflow, "gate");
  assert.ok(integration.includes("image: postgres:17-alpine"));
  assert.ok(integration.includes("image: redis:7-alpine"));
  assert.ok(integration.includes("npm run redis:tls-contract"));
  assert.ok(integration.includes("--tls-port 6380"));
  assert.ok(integration.includes("REDIS_TLS_TEST_WRONG_CA"));
  assert.ok(integration.includes("npm run worker:recovery-contract"));
  assert.ok(integration.includes("npm run db:migrate:release"));
  assert.ok(integration.includes("npm run db:privileges:verify"));
  assert.ok(integration.includes("npm run db:restore:test"));
  assert.ok(integration.includes("npm run db:budget:check"));
  assert.ok(integration.includes("npm run test:integration"));
  assert.ok(integration.includes("W1.17_CLI_BUDGET_MEASUREMENT"));
  assert.ok(integration.includes("cli-operation-checkpoints.integration.spec.ts"));
  assert.ok(integration.includes("W1.17 PostgreSQL integration"));
  assert.ok(integration.includes("GITHUB_STEP_SUMMARY"));
  assert.ok(integration.includes("measurement.maxRowsPerChunk"));
  assert.ok(integration.includes("measurement.maxTransactionMs"));
  assert.ok(integration.includes("measurement.elapsedMs"));
  assert.ok(gate.includes("needs: [changes, backend, backend-integration,"));
  assert.ok(gate.includes("needs.backend-integration.result"));
});

test("integration-only dispatch runs the disposable DB job and suppresses every other gate", () => {
  const workflow = readFileSync(workflowPath, "utf8");
  const inputs = workflow.slice(
    workflow.indexOf("  workflow_dispatch:"),
    workflow.indexOf("concurrency:"),
  );
  const integration = readJob(workflow, "backend-integration");
  const gate = readJob(workflow, "gate");

  assert.ok(inputs.includes("integration_only:"));
  assert.ok(inputs.includes("default: false"));
  assert.ok(integration.includes("inputs.integration_only == true"));
  assert.ok(integration.includes("inputs.backend_integration == 'force'"));
  for (const job of [
    "backend", "container", "frontend", "docs-guard", "service-form-audit",
    "settings-secret-inventory", "e2e", "e2e-install-wizard",
  ]) {
    assert.ok(
      readJob(workflow, job).includes("inputs.integration_only != true"),
      `${job} must stay out of an integration-only dispatch`,
    );
  }
  assert.ok(gate.includes("INTEGRATION_ONLY"));
  assert.ok(gate.includes("INTEGRATION_RESULT"));
  assert.ok(gate.includes("Integration-only dispatch invalid"));
});

// Stvarna regresija (2026-10-05): korak je dobio drugi `run:` umjesto novog
// koraka — GitHub je odbio cijeli workflow (run je završio bez ijednog joba).
test("hvata ponovljeni ključ u istom bloku, a ne u susjednim koracima", () => {
  const duplicated = [
    "jobs:",
    "  frontend:",
    "    steps:",
    "      - name: Check docs content and mirror sync",
    "        run: node ../scripts/check-docs-content.mjs",
    "        run: node --test ../scripts/check-docs-content.test.mjs",
  ].join("\n");
  assert.deepEqual(findWorkflowProblems(duplicated, "ci.yml"), [
    'ci.yml:6 ponovljeni ključ "run" u istom bloku — GitHub odbija cijeli workflow',
  ]);

  // Isti ključ u dva različita koraka (ili dva elementa liste) je ispravan.
  const separate = [
    "jobs:",
    "  frontend:",
    "    steps:",
    "      - uses: actions/checkout@v5",
    "        with:",
    "          fetch-depth: 0",
    "      - name: Check docs content and mirror sync",
    "        run: node ../scripts/check-docs-content.mjs",
    "      - name: Test the docs-content guard itself",
    "        run: node --test ../scripts/check-docs-content.test.mjs",
  ].join("\n");
  assert.deepEqual(findWorkflowProblems(separate, "ci.yml"), []);
});

test("Val 6 inbound E2E reads SMTP fixture secrets first with variable fallback", () => {
  const job = readJob(readFileSync(workflowPath, "utf8"), "e2e");
  for (const name of ["E2E_VAL6_SMTP_HOST", "E2E_VAL6_SMTP_PORT", "E2E_VAL6_SMTP_SECURE", "E2E_VAL6_INBOUND_ADDRESS"]) {
    assert.ok(job.includes(`${name}: \${{ secrets.${name} || vars.${name} }}`), name);
  }
  for (const name of ["E2E_VAL6_SMTP_USERNAME", "E2E_VAL6_SMTP_PASSWORD"]) {
    assert.ok(job.includes(`${name}: \${{ secrets.${name} }}`), name);
  }
});

test("E2E SSH database tunnel uses keepalives during long browser runs", () => {
  const job = readJob(readFileSync(workflowPath, "utf8"), "e2e");
  const start = job.indexOf('name: Open an SSH tunnel to the database (optional)');
  const end = job.indexOf('- name: Build the test-only actor provisioning CLI (opt-in)', start);
  assert.ok(start >= 0 && end > start);
  const step = job.slice(start, end);
  assert.ok(step.includes('-o ExitOnForwardFailure=yes'));
  assert.ok(step.includes('-o ServerAliveInterval=30'));
  assert.ok(step.includes('-o ServerAliveCountMax=6'));
});

test("W1.17 E2E actor provisioning is runner-only and follows a positive API target pin", () => {
  const workflow = readFileSync(workflowPath, "utf8");
  const job = readJob(workflow, "e2e");
  const attestation = job.indexOf("- id: e2e-target-attestation");
  const tunnel = job.indexOf("- id: e2e-db-tunnel");
  const build = job.indexOf("- name: Build the test-only actor provisioning CLI (opt-in)");
  const provision = job.indexOf("- name: Ensure actors from the attested test runner (opt-in)");
  const browser = job.indexOf("- run: npx playwright install --with-deps chromium");
  assert.ok(attestation >= 0 && tunnel > attestation && build > tunnel && provision > build && browser > provision);
  const actorPath = job.slice(build, browser);
  assert.ok(actorPath.includes("vars.E2E_ENSURE_ACTORS == 'true'"));
  assert.ok(actorPath.includes("E2E_DATABASE_TUNNEL_ATTESTED"));
  assert.ok(actorPath.includes("steps.e2e-target-attestation.outputs.database_fingerprint"));
  assert.ok(actorPath.includes('node ../backend/dist/src/cli/ensure-e2e-actors.js --stdin'));
  assert.ok(!actorPath.includes("docker exec"));
  assert.ok(!actorPath.includes("E2E_SUPERADMIN_PASSWORD:") || actorPath.includes("E2E_SUPERADMIN_PASSWORD: ${{ secrets.E2E_SUPERADMIN_PASSWORD }}"));
  assert.ok(job.slice(attestation, build).includes("/health/e2e-target"));
  assert.ok(workflow.includes("E2E_TARGET_DATABASE_NAME: ${{ steps.e2e-target-attestation.outputs.database_name }}"));
});

test("W1.17 CLI manifest and both image boundaries are required in CI", () => {
  const workflow = readFileSync(workflowPath, "utf8");
  const backend = readJob(workflow, "backend");
  const container = readJob(workflow, "container");
  assert.ok(backend.includes("npm run cli:safety:check"));
  assert.ok(backend.includes("npm run cli:safety:test"));
  assert.ok(container.includes("docker build --pull --target runtime"));
  assert.ok(container.includes("docker build --pull --target operator"));
  assert.ok(container.includes("npm run container:operator:test"));
  assert.ok(container.includes("Backend operator artifact failure"));
});

test("install-wizard global setup requires the disposable target pins", () => {
  const workflow = readFileSync(workflowPath, "utf8");
  const job = readJob(workflow, "e2e-install-wizard");
  assert.ok(job.includes("E2E_API_URL: ${{ vars.E2E_API_URL }}"));
  assert.ok(job.includes("E2E_TARGET_ID: ${{ vars.E2E_TARGET_ID }}"));
  assert.ok(job.includes("E2E_TARGET_DATABASE_FINGERPRINT: ${{ vars.E2E_TARGET_DATABASE_FINGERPRINT }}"));
  const setup = readFileSync(new URL("../e2e/install-wizard/playwright.install-global-setup.ts", import.meta.url), "utf8");
  assert.ok(setup.includes("requireE2ETargetAttestation"));
});
