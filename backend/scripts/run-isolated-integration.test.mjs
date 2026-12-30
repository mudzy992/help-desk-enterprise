import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { URL, fileURLToPath } from "node:url";
import { buildDatabaseName, integrationSpecs, runIsolatedIntegration, withDatabaseName } from "./run-isolated-integration.mjs";

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function discoverIntegrationSpecs(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return discoverIntegrationSpecs(file);
    if (!entry.isFile() || !entry.name.endsWith(".integration.spec.ts")) return [];
    return [path.relative(backendRoot, file).split(path.sep).join("/")];
  });
}

test("svaki real-DB suite dobija kratko i sigurno ime baze", () => {
  assert.ok(integrationSpecs.includes("src/cli/safety/cli-operation-checkpoints.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/common/principal-context/role-assignment-analyzer.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/common/principal-context/user-role-constraint-migration.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/common/idempotency/request-idempotency.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/common/outbox/transactional-outbox.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/inbound-email/inbound-email-recovery.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/notifications/fan-out/notification-fan-out-outbox.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/changes/change-downtime-outbox.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/sla/sla-write-lock.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/sla/sla-compliance-aggregation.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/common/optimistic-concurrency/optimistic-concurrency.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/common/database-lock/database-lock.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/common/bulk-command/bulk-command.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/common/storage-write/storage-write.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/common/cache-invalidation/cache-invalidation.integration.spec.ts"));
  const requiredTicketEvidence = [
    "src/modules/tickets/ticket-message-command.integration.spec.ts",
    "src/modules/tickets/approvals/ticket-approval-concurrency.integration.spec.ts",
    "src/modules/tickets/attachments/attachment-lifecycle.integration.spec.ts",
    "src/modules/tickets/bulk/ticket-bulk-operation.integration.spec.ts",
    "src/modules/tickets/export/ticket-export-scope.integration.spec.ts",
    "src/modules/tickets/guardrails/guardrail-distributed-claim.integration.spec.ts",
    "src/modules/tickets/guardrails/guardrail-effect-transaction.integration.spec.ts",
    "src/modules/tickets/remote/remote-rate-limit.integration.spec.ts",
    "src/modules/tickets/reopen/reopen-same-ticket.integration.spec.ts",
    "src/modules/tickets/saved-views/saved-view-concurrency.integration.spec.ts",
    "src/modules/tickets/split/split-attachment-storage.integration.spec.ts",
    "src/modules/tickets/ticket-side-effect-outbox.integration.spec.ts",
  ];
  for (const spec of requiredTicketEvidence) assert.ok(integrationSpecs.includes(spec), `nedostaje obavezni ticket evidence shard: ${spec}`);
  assert.ok(integrationSpecs.includes("src/common/principal-context/principal-authority.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/authentication/session-revocation.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/authentication/mfa-token-claim.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/authentication/passkey-counter-cas.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/websocket/socket-session-invalidation.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/websocket/websocket-abuse-limiter.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/authorization/evaluate-resource-policy.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/authorization/route-authorization-negative-matrix.integration.spec.ts"));
  assert.ok(
    integrationSpecs.includes("src/modules/routing/routing-critical-matrix.integration.spec.ts"),
    "nedostaje obavezni routing critical-matrix PostgreSQL shard",
  );
  assert.ok(
    integrationSpecs.includes(
      "src/modules/service-onboarding/service-onboarding-routing-coverage.integration.spec.ts",
    ),
    "nedostaje BA-routing-02 onboarding routing-coverage PostgreSQL shard",
  );
  assert.ok(
    integrationSpecs.includes("src/modules/service-catalog/service-catalog-optimistic-concurrency.integration.spec.ts"),
    "nedostaje obavezni BA-09 service-catalog optimistic-concurrency PostgreSQL shard",
  );
  assert.ok(
    integrationSpecs.includes("src/modules/service-catalog/service-catalog-pagination.integration.spec.ts"),
    "nedostaje obavezni BA-10 service-catalog PostgreSQL shard",
  );
  assert.ok(
    integrationSpecs.includes(
      "src/modules/service-catalog/service-downtime-window-overlap.integration.spec.ts",
    ),
    "nedostaje obavezni BA-07 downtime-overlap PostgreSQL shard",
  );
  assert.ok(
    integrationSpecs.includes(
      "src/modules/service-catalog/service-category-parent-race.integration.spec.ts",
    ),
    "nedostaje obavezni BA-08 category-parent PostgreSQL shard",
  );
  assert.ok(
    integrationSpecs.includes(
      "src/modules/service-catalog/service-form-version-immutability.integration.spec.ts",
    ),
    "nedostaje obavezni BA-01 form-version concurrency PostgreSQL shard",
  );
  assert.ok(
    integrationSpecs.includes(
      "src/modules/service-catalog/service-form-version-activation.integration.spec.ts",
    ),
    "nedostaje obavezni BA-05 concurrent form activation PostgreSQL shard",
  );
  assert.ok(
    integrationSpecs.includes(
      "src/modules/service-catalog/service-form-version-create.integration.spec.ts",
    ),
    "nedostaje obavezni BA-06 concurrent form-version create PostgreSQL shard",
  );
  assert.ok(
    integrationSpecs.includes(
      "src/modules/config-versioning/apply-catalog-snapshot.integration.spec.ts",
    ),
    "nedostaje obavezni BA-02 config catalog PostgreSQL shard",
  );
  assert.ok(integrationSpecs.includes("src/modules/audit-log/partitioned-audit-chain.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/audit-log/audit-scope-provenance.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/security/step-up-policy.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/assets/asset-scope-display.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/assets/asset-hard-delete.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/assets/asset-license-assignment-scope.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/assets/asset-version-cas.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/assets/asset-relations-concurrency.integration.spec.ts"));
  assert.ok(
    integrationSpecs.includes("src/modules/groups/fallback-cardinality.integration.spec.ts"),
    "nedostaje obavezni BA-groups-03 fallback-cardinality PostgreSQL shard",
  );
  assert.ok(integrationSpecs.includes("src/modules/assets/asset-unique-attributes.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/assets/asset-import-apply.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/assets/asset-business-audit.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/assets/asset-operations-metrics.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/assets/transfers/asset-transfer-template-version.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/assets/asset-ticket-primary-invariant.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/assets/directory/asset-directory-sync-lease.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/assets/asset-scheduler-reconciliation.integration.spec.ts"));
  assert.ok(integrationSpecs.includes("src/modules/assets/reminders/asset-reminder-email-delivery.integration.spec.ts"));
  const names = integrationSpecs.map((spec, index) => buildDatabaseName(index + 1, spec));
  assert.equal(new Set(names).size, integrationSpecs.length);
  for (const name of names) {
    assert.match(name, /^[a-z0-9_]+$/u);
    assert.ok(name.length <= 63);
  }
});

test("BA-announcements-02 visibility PostgreSQL integration spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes("src/modules/announcements/announcement-visibility.integration.spec.ts"),
    "nedostaje BA-announcements-02 active/archive audience-cap PostgreSQL shard",
  );
});

test("BA-notifications-06 mark-all-read PostgreSQL integration spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes("src/modules/notifications/notification-mark-all-read.integration.spec.ts"),
    "nedostaje BA-notifications-06 mark-all-read cutoff PostgreSQL shard",
  );
});

test("BA-integration-queue-01 dispatch recovery PostgreSQL integration spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes("src/modules/integration-queue/integration-job-dispatch-recovery.integration.spec.ts"),
    "nedostaje BA-integration-queue-01 dual-write recovery PostgreSQL shard",
  );
});

test("BA-integration-queue-02 processor claim PostgreSQL integration spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes("src/modules/integration-queue/integration-job-processor-claim.integration.spec.ts"),
    "nedostaje BA-integration-queue-02 atomic processor-claim PostgreSQL shard",
  );
});

test("BA-integration-queue-03 Edge publication outcome integration spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes(
      "src/modules/integration-queue/integration-job-edge-event-delivery.integration.spec.ts",
    ),
    "nedostaje BA-integration-queue-03 PostgreSQL + Redis outcome shard",
  );
});

test("W9.9 health/global limiter Redis integration spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes("src/common/global-http-policy/global-http-rate-limit.integration.spec.ts"),
    "nedostaje BA-health-09 independent health budget Redis shard",
  );
});

test("W9.16 support-bundle admission Redis spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes(
      "src/modules/observability/support-bundle-admission.integration.spec.ts",
    ),
    "nedostaje BA-obs-02 cross-replica cooldown/lease/quota Redis shard",
  );
});

test("W9.18 support-bundle approval Redis spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes(
      "src/modules/observability/support-bundle-export-request.integration.spec.ts",
    ),
    "nedostaje W9.18 four-eyes CAS, immutable scope, TTL, and one-time-use Redis shard",
  );
});

test("W9.21 support-bundle lifecycle audit PostgreSQL spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes(
      "src/modules/observability/support-bundle-export-lifecycle.integration.spec.ts",
    ),
    "nedostaje BA-obs-07 trajni PostgreSQL dokaz generation i HTTP-delivery audit ishoda",
  );
});

test("W9.7 Redis capability matrix integration spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes("src/modules/health/redis-capability-matrix.integration.spec.ts"),
    "nedostaje BA-health-07 real-Redis SET/TTL/BullMQ/PubSub capability shard",
  );
});

test("W9.10 health-controller delivery/cancellation integration spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes("src/modules/health/health-controller.integration.spec.ts"),
    "nedostaje BA-health-10 HTTP delivery, real PostgreSQL/Redis cancellation i resource-leak shard",
  );
});

test("BA-xcut-21 API-to-BullMQ trace propagation integration spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes("src/common/observability/trace-context-propagation.integration.spec.ts"),
    "nedostaje W3C trace context propagation PostgreSQL + Redis CI shard",
  );
});

test("BA-notifications-07 SMTP crash-recovery PostgreSQL integration spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes("src/modules/notifications/email/notification-email-delivery-recovery.integration.spec.ts"),
    "nedostaje BA-notifications-07 UNKNOWN delivery recovery PostgreSQL shard",
  );
});

test("BA-notifications-08 inbox pagination PostgreSQL integration spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes("src/modules/notifications/notifications-list-pagination.integration.spec.ts"),
    "nedostaje BA-notifications-08 inbox pagination PostgreSQL shard",
  );
});

test("BA-notifications-13 shared test-email Redis integration spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes(
      "src/modules/notifications/email-templates/test-email-rate-limiter.integration.spec.ts",
    ),
    "nedostaje BA-notifications-13 shared Redis limiter integration suite",
  );
});

test("BA-templates-01 management-read PostgreSQL integration spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes("src/modules/templates/management-read-scope.integration.spec.ts"),
    "nedostaje obavezni BA-templates-01 management-read scope PostgreSQL shard",
  );
});

test("BA-templates-07 playbook name uniqueness PostgreSQL integration spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes("src/modules/templates/playbooks/playbook-name-uniqueness.integration.spec.ts"),
    "nedostaje BA-templates-07 playbook name uniqueness PostgreSQL shard",
  );
});

test("BA-templates-03 concurrent definition PostgreSQL integration spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes(
      "src/modules/templates/playbooks/playbook-definition-concurrency.integration.spec.ts",
    ),
    "nedostaje obavezni BA-templates-03 playbook definition concurrency shard",
  );
});

test("BA-templates-08 response-template concurrency PostgreSQL spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes("src/modules/templates/response-template-definition-concurrency.integration.spec.ts"),
    "nedostaje BA-templates-08 response-template definition concurrency shard",
  );
});

test("BA-templates-04/10 checklist concurrency PostgreSQL spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes(
      "src/modules/templates/ticket-playbooks/ticket-playbooks-concurrency.integration.spec.ts",
    ),
    "nedostaje obavezni BA-templates-04/10 checklist concurrency shard",
  );
});

test("BA-templates-05/11 auto-attach/realtime outbox PostgreSQL spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes("src/modules/tickets/ticket-playbook-auto-attach.integration.spec.ts"),
    "nedostaje obavezni BA-templates-05/11 auto-attach/realtime recovery shard",
  );
});

test("BA-templates-06 config snapshot PostgreSQL spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes("src/modules/config-versioning/apply-templates-snapshot.integration.spec.ts"),
    "nedostaje BA-templates-06 config snapshot shard",
  );
});

test("svaki config-versioning PostgreSQL integration spec je registrovan za CI (W3.65)", () => {
  // W3.65: `shadow-evidence.integration.spec.ts` (W3.64) was written but never added to
  // the runner, so it compiled and never ran - the same lie as a skipped suite. The
  // directory is now guarded the way `changes/` is, so a new spec cannot be born inert.
  const directory = path.join(backendRoot, "src/modules/config-versioning");
  const discovered = discoverIntegrationSpecs(directory).sort();
  const registered = integrationSpecs
    .filter(
      (spec) =>
        spec.startsWith("src/modules/config-versioning/") && spec.endsWith(".integration.spec.ts"),
    )
    .sort();
  assert.deepEqual(
    registered,
    discovered,
    "svaki config-versioning integration fajl mora biti izvršen u isolated PostgreSQL runneru",
  );
  assert.ok(
    integrationSpecs.includes(
      "src/modules/config-versioning/package/config-package-import.integration.spec.ts",
    ),
    "nedostaje W3.65 package import ledger shard",
  );
});

test("svaki changes PostgreSQL integration spec je registrovan za CI (BA-changes-20)", () => {
  const directory = path.join(backendRoot, "src/modules/changes");
  const discovered = discoverIntegrationSpecs(directory).sort();
  const registered = integrationSpecs
    .filter((spec) => spec.startsWith("src/modules/changes/") && spec.endsWith(".integration.spec.ts"))
    .sort();
  assert.deepEqual(
    registered,
    discovered,
    "svaki changes integration fajl mora biti izvršen u isolated PostgreSQL runneru",
  );
  assert.ok(
    integrationSpecs.includes("src/modules/changes/change-approvals-concurrency.integration.spec.ts"),
    "nedostaje BA-changes-20 CAB glasovanje/concurrency shard",
  );
});

test("svaki templates PostgreSQL integration spec je registrovan za CI (BA-templates-13)", () => {
  const directory = path.join(backendRoot, "src/modules/templates");
  const discovered = discoverIntegrationSpecs(directory).sort();
  const registered = integrationSpecs
    .filter((spec) => spec.startsWith("src/modules/templates/") && spec.endsWith(".integration.spec.ts"))
    .sort();
  assert.deepEqual(
    registered,
    discovered,
    "svaki templates integration fajl mora biti izvršen u isolated PostgreSQL runneru",
  );
});

test("svaki service-catalog PostgreSQL integration spec je registrovan za CI", () => {
  const directory = path.join(backendRoot, "src/modules/service-catalog");
  const discovered = discoverIntegrationSpecs(directory).sort();
  const registered = integrationSpecs
    .filter((spec) => spec.startsWith("src/modules/service-catalog/") && spec.endsWith(".integration.spec.ts"))
    .sort();
  assert.deepEqual(
    registered,
    discovered,
    "svaki service-catalog integration fajl mora biti izvršen u isolated PostgreSQL runneru",
  );
});

test("BA-search-07 query-plan PostgreSQL integration spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes("src/modules/search/search-query-plan.integration.spec.ts"),
    "nedostaje BA-search-07 EXPLAIN shard za `contains` nad imenikom i KB naslovom",
  );
});

test("svaki knowledge-base PostgreSQL integration spec je registrovan za CI (BA-knowledge-base-07)", () => {
  const directory = path.join(backendRoot, "src/modules/knowledge-base");
  const discovered = discoverIntegrationSpecs(directory).sort();
  const registered = integrationSpecs
    .filter((spec) => spec.startsWith("src/modules/knowledge-base/") && spec.endsWith(".integration.spec.ts"))
    .sort();
  assert.deepEqual(
    registered,
    discovered,
    "svaki knowledge-base integration fajl mora biti izvršen u isolated PostgreSQL runneru",
  );
  assert.ok(
    integrationSpecs.includes("src/modules/knowledge-base/knowledge-feedback-concurrency.integration.spec.ts"),
    "nedostaje BA-knowledge-base-07 rating concurrency shard",
  );
});

test("svaki users/security PostgreSQL integration spec je registrovan za CI (W2.22/W2.23)", () => {
  // Guard against the W2.22 slip: a spec that exists but is not listed here is
  // silently skipped by the isolated runner, so a package can be "green" without
  // its real-database proof ever executing.
  for (const directory of ["src/modules/users", "src/modules/security"]) {
    const discovered = discoverIntegrationSpecs(path.join(backendRoot, directory)).sort();
    const registered = integrationSpecs
      .filter((spec) => spec.startsWith(`${directory}/`) && spec.endsWith(".integration.spec.ts"))
      .sort();
    assert.deepEqual(
      registered,
      discovered,
      `svaki ${directory} integration fajl mora biti izvršen u isolated PostgreSQL runneru`,
    );
  }
});

test("runner pokusa svaki suite i prijavi sve padove, ne samo prvi", () => {
  /*
    W1.10 (`BA-xcut-12`): the loop used to abort on the first failure, so a job that
    found a broken suite hid every suite behind it — each iteration cost another full
    CI run to discover the next problem. This pins the loop's contract without a
    database: runIsolatedIntegration is exercised with a fake client and a fake jest
    runner injected through the module's own seams is not available, so the contract
    is asserted on the source: every spec is attempted, failures are collected, and
    the run still ends in a throw.
  */
  const source = readFileSync(path.join(backendRoot, "scripts/run-isolated-integration.mjs"), "utf8");
  const loop = source.slice(source.indexOf("for (const [index, spec] of specs.entries())"));
  assert.match(loop, /catch \(error\)/u, "pad jednog suitea mora biti uhvacen, ne propagiran iz petlje");
  assert.match(loop, /failures\.push/u, "pad mora biti zapisan za zavrsni izvjestaj");
  assert.match(loop, /failures\.length > 0/u, "run mora pasti ako je bilo koji suite pao");
  assert.match(loop, /DROP DATABASE IF EXISTS/u, "baza se mora ocistiti i poslije pada");
  // The summary must name the failing suites: "1 od N nije proslo" without names is
  // another report that says less than the truth.
  assert.match(loop, /for \(const failure of failures\)/u);
  assert.equal(typeof runIsolatedIntegration, "function");
});

test("nijedan integration spec ne mutira ChangeLog sirovo — samo kroz maintenance helper", () => {
  /*
    W1.10 (`BA-xcut-12`): two dormant suites were found deleting change-log rows with
    `prisma.changeLog.deleteMany(...)` straight from the root client, which the
    append-only trigger refuses (`42501 CHANGELOG_APPEND_ONLY:DELETE`). The product
    already has the one sanctioned door — `deleteChangeLogRows` /
    `preserveChangeLogActorSubject`, which open a named maintenance session inside a
    transaction. This guard is static, so it costs nothing and fails at review time
    instead of after a 27-minute database job.
  */
  const offenders = [];
  for (const spec of discoverIntegrationSpecs(path.join(backendRoot, "src"))) {
    const source = readFileSync(path.join(backendRoot, spec), "utf8");
    const raw = [...source.matchAll(/changeLog\.(deleteMany|delete|update|updateMany)\(/gu)];
    if (raw.length === 0) continue;
    // A spec that is *about* the append-only refusal is allowed to provoke it, as long
    // as it expects the refusal.
    const expectsRefusal = /CHANGELOG_APPEND_ONLY|toThrow|rejects/u.test(source);
    if (!expectsRefusal) offenders.push(spec);
  }
  assert.deepEqual(offenders, [], "sirova mutacija ChangeLog-a u integration specu");
});

test("svaki real-DB suite u src/ je registrovan za CI — nijedan se ne preskace tiho", () => {
  /*
    W1.10 (`BA-xcut-12`) slip this catches: a new `*.integration.spec.ts` was written,
    the pull request was green (PG+Redis passed), and the spec had **never run** —
    because this runner only executes what `integrationSpecs` lists, and `testRegex:
    .*\\.spec\\.ts$` does not make the isolated job run it either. A package can
    therefore look proven while its only real-database proof is dormant.

    The guard is deliberately the whole `src/` tree, not a hand-picked list of
    directories (the W2.22 guard covered `users`/`security` only, so the same slip
    happened again outside them).
  */
  const discovered = discoverIntegrationSpecs(path.join(backendRoot, "src")).sort();
  const registered = [...integrationSpecs].sort();
  const dormant = discovered.filter((spec) => !registered.includes(spec));
  const dangling = registered.filter((spec) => !discovered.includes(spec));
  assert.deepEqual(dormant, [], "integration spec postoji ali nije na listi, pa se nikad ne izvršava");
  assert.deepEqual(dangling, [], "lista izvršava spec koji ne postoji");
});

test("mijenja samo database pathname u URL-u", () => {
  const result = new URL(withDatabaseName(
    "postgresql://user:pass@127.0.0.1:5432/template?schema=public",
    "it_1_retention",
  ));
  assert.equal(result.pathname, "/it_1_retention");
  assert.equal(result.username, "user");
  assert.equal(result.password, "pass");
  assert.equal(result.searchParams.get("schema"), "public");
});

test("odbija database ime koje može postati SQL/URL injection", () => {
  assert.throws(
    () => withDatabaseName("postgresql://u:p@localhost/base", 'bad";DROP DATABASE base'),
    /nesigurno ime/u,
  );
});

test("W1.13 database instrumentation integration spec je registrovan za CI", () => {
  assert.ok(
    integrationSpecs.includes(
      "src/common/database/database-instrumentation.integration.spec.ts",
    ),
    "nedostaje BA-xcut-11 timeout/instrumentation PostgreSQL dokaz",
  );
});
