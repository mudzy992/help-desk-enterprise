#!/usr/bin/env node
/* global console */
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { URL, pathToFileURL } from "node:url";
import pg from "pg";

const { Client } = pg;

export const integrationSpecs = Object.freeze([
  // W1.17 (BA-xcut-25): PostgreSQL proves target/input/state binding, lease fencing,
  // atomic domain-chunk/checkpoint/audit commits, and recovery from an expired claim.
  "src/cli/safety/cli-operation-checkpoints.integration.spec.ts",
  "src/common/principal-context/role-assignment-analyzer.integration.spec.ts",
  "src/common/principal-context/user-role-constraint-migration.integration.spec.ts",
  "src/common/principal-context/principal-authority.integration.spec.ts",
  "src/common/idempotency/request-idempotency.integration.spec.ts",
  "src/common/outbox/transactional-outbox.integration.spec.ts",
  "src/modules/inbound-email/inbound-email-recovery.integration.spec.ts",
  "src/modules/announcements/announcement-visibility.integration.spec.ts",
  "src/modules/announcements/announcement-scheduler-reconciliation.integration.spec.ts",
  "src/modules/notifications/fan-out/notification-fan-out-outbox.integration.spec.ts",
  "src/modules/notifications/email/notification-email-delivery-recovery.integration.spec.ts",
  "src/modules/integration-queue/integration-job-dispatch-recovery.integration.spec.ts",
  "src/modules/integration-queue/integration-job-processor-claim.integration.spec.ts",
  "src/modules/integration-queue/integration-job-edge-event-delivery.integration.spec.ts",
  // W1.15 (BA-xcut-21): real Redis proves trace metadata survives BullMQ enqueue/worker processing.
  "src/common/observability/trace-context-propagation.integration.spec.ts",
  // W1.16 (BA-xcut-22) + W9.9 (BA-health-09): API/health fixed-window budgets are shared atomically across replicas through real Redis.
  "src/common/global-http-policy/global-http-rate-limit.integration.spec.ts",
  "src/modules/notifications/email-templates/test-email-rate-limiter.integration.spec.ts",
  "src/modules/notifications/notifications-list-pagination.integration.spec.ts",
  "src/modules/notifications/notification-mark-all-read.integration.spec.ts",
  "src/modules/changes/change-downtime-outbox.integration.spec.ts",
  "src/modules/change-log/change-log-transaction.integration.spec.ts",
  "src/modules/change-log/change-log-invariants.integration.spec.ts",
  // W3.22 (BA-security-audit-webhook-01): a skipped range is a durable row and a
  // replay after recovery sends the original events and marks it REPLAYED.
  "src/modules/security-audit-webhook/security-audit-webhook.quarantine.integration.spec.ts",
  // W3.47 (BA-security-audit-webhook-09): the exchange matrix against the real
  // store and the real poster transport - parallel ticks, dead lease, timeout,
  // give-up and replay, refused payloads, a rotation the receiver verifies, and
  // the crash window between "accepted" and "cursor written".
  "src/modules/security-audit-webhook/security-audit-webhook.matrix.integration.spec.ts",
  // W3.24 (BA-settings-01): raw SQL sees only ciphertext, and the rotation path
  // converts a legacy plaintext row without losing the value.
  "src/modules/settings/settings-secret-storage.integration.spec.ts",
  // W9.4 (BA-health-04): PostgreSQL remains authoritative; real Redis carries a
  // best-effort worker stale-threshold mirror that refresh repairs from the DB.
  "src/modules/settings/worker-heartbeat-stale-threshold.integration.spec.ts",
  // W3.25 (BA-settings-02): one revision per commit, and a critical value written
  // over another connection is what the next request serves.
  "src/modules/settings/settings-revision.integration.spec.ts",
  // W3.26 (BA-settings-03): two connections, parent-off and dependent-on at the
  // same time, and the invariant still holds afterwards.
  "src/modules/settings/settings-concurrency.integration.spec.ts",
  // W3.59 (BA-settings-09): two connections holding the same revision - exactly one
  // commits - and a save that quotes a preview taken before another write is refused
  // instead of executing the newer reset plan.
  "src/modules/settings/settings-preview-revision.integration.spec.ts",
  // W3.27 (BA-config-versioning-04): one ACTIVE row at the database, an advisory
  // lock that makes the second activation read the first one's commit, and a
  // compare-and-set that lets exactly one of two writers promote.
  "src/modules/config-versioning/config-version-activation.integration.spec.ts",
  // W3.32 (BA-config-versioning-08): the version number is allocated under the same lock
  // the row is written with, so two captures never share a number.
  "src/modules/config-versioning/config-version-number.integration.spec.ts",
  // W3.64 (BA-config-versioning-12): after a real run the row is SHADOW and carries the
  // evidence, and a version whose decision was taken cannot receive one afterwards.
  "src/modules/config-versioning/shadow-evidence.integration.spec.ts",
  // W3.65 (BA-config-versioning-13): the import ledger is claimed before the version
  // number is allocated, so one package is exactly one version even under two
  // simultaneous imports - and the loser burns no number.
  "src/modules/config-versioning/package/config-package-import.integration.spec.ts",
  // W3.27 regression: snapshot upserts queue behind the directory bootstrap's
  // check-and-create transaction on the shared settings revision row.
  "src/modules/config-versioning/apply-settings-snapshot.integration.spec.ts",
  // W3.69 (BA-config-versioning-17): the notice an apply owes is written inside the
  // apply transaction, so a rolled-back apply leaves none and a committed one reaches a
  // second instance - which converges on the revision the database holds, not the row's.
  "src/modules/config-versioning/configuration-invalidation.integration.spec.ts",
  "src/modules/changes/change-approvals-concurrency.integration.spec.ts",
  "src/modules/groups/fallback-cardinality.integration.spec.ts",
  "src/modules/groups/group-membership-revoke.integration.spec.ts",
  "src/modules/groups/group-conflict-concurrency.integration.spec.ts",
  "src/modules/groups/group-delete-assignment-race.integration.spec.ts",
  "src/modules/groups/group-membership-invalidation.integration.spec.ts",
  "src/modules/users/user-provisioning.integration.spec.ts",
  "src/modules/problems/problem-ticket-unlink.integration.spec.ts",
  "src/modules/problems/problem-asset-scope.integration.spec.ts",
  "src/modules/tickets/problem-delegation.integration.spec.ts",
  "src/common/optimistic-concurrency/optimistic-concurrency.integration.spec.ts",
  "src/common/database-lock/database-lock.integration.spec.ts",
  // W1.13 (BA-xcut-11): real PostgreSQL proves startup timeout settings on Prisma's
  // dedicated transaction client, actual statement/lock cancellation, and exact query
  // counts for both pool queries and interactive transactions.
  "src/common/database/database-instrumentation.integration.spec.ts",
  // W1.20 (BA-xcut-28): one replica writes and a second reads the durable recent-log store.
  "src/common/request-context/recent-request-log.store.integration.spec.ts",
  // W9.15 (BA-obs-01): PostgreSQL-backed 6,000-row support bundle is page-serialized into a valid ZIP.
  "src/modules/observability/support-bundle-large-synthetic.integration.spec.ts",
  // W9.16 (BA-obs-02): real Redis proves cross-replica export admission, cooldown, and bounded quota cardinality.
  "src/modules/observability/support-bundle-admission.integration.spec.ts",
  // W9.18: real Redis proves the four-eyes approval CAS, scope binding, ownership, TTL, and one-time use.
  "src/modules/observability/support-bundle-export-request.integration.spec.ts",
  // W9.21 (BA-obs-07): PostgreSQL persists distinct generation and HTTP-delivery audit outcomes.
  "src/modules/observability/support-bundle-export-lifecycle.integration.spec.ts",
  "src/common/bulk-command/bulk-command.integration.spec.ts",
  "src/common/storage-write/storage-write.integration.spec.ts",
  "src/common/cache-invalidation/cache-invalidation.integration.spec.ts",
  "src/modules/tickets/ticket-message-command.integration.spec.ts",
  "src/modules/tickets/confidential/break-glass-command.integration.spec.ts",
  "src/modules/tickets/bulk/ticket-bulk-operation.integration.spec.ts",
  "src/modules/tickets/split/split-attachment-storage.integration.spec.ts",
  "src/modules/tickets/approvals/ticket-approval-concurrency.integration.spec.ts",
  "src/modules/tickets/attachments/attachment-lifecycle.integration.spec.ts",
  "src/modules/tickets/export/ticket-export-scope.integration.spec.ts",
  "src/modules/tickets/guardrails/guardrail-distributed-claim.integration.spec.ts",
  "src/modules/tickets/guardrails/guardrail-effect-transaction.integration.spec.ts",
  "src/modules/tickets/remote/remote-rate-limit.integration.spec.ts",
  "src/modules/tickets/reopen/reopen-same-ticket.integration.spec.ts",
  "src/modules/tickets/saved-views/saved-view-concurrency.integration.spec.ts",
  "src/modules/tickets/ticket-side-effect-outbox.integration.spec.ts",
  "src/modules/tickets/ticket-playbook-auto-attach.integration.spec.ts",
  "src/modules/on-call/on-call.integration.spec.ts",
  "src/modules/authentication/session-revocation.integration.spec.ts",
  "src/modules/authentication/mfa-token-claim.integration.spec.ts",
  "src/modules/authentication/passkey-counter-cas.integration.spec.ts",
  "src/modules/websocket/socket-session-invalidation.integration.spec.ts",
  "src/modules/websocket/ws-redis-adapter.integration.spec.ts",
  "src/modules/websocket/ws-redis-adapter-outage.integration.spec.ts",
  "src/modules/websocket/websocket-abuse-limiter.integration.spec.ts",
  "src/modules/authorization/evaluate-resource-policy.integration.spec.ts",
  "src/modules/authorization/route-authorization-negative-matrix.integration.spec.ts",
  "src/modules/rbac/seed-default-role-permissions.integration.spec.ts",
  "src/modules/routing/routing-critical-matrix.integration.spec.ts",
  "src/modules/service-onboarding/service-onboarding-routing-coverage.integration.spec.ts",
  "src/modules/templates/management-read-scope.integration.spec.ts",
  "src/modules/templates/playbooks/playbook-name-uniqueness.integration.spec.ts",
  "src/modules/templates/playbooks/playbook-definition-concurrency.integration.spec.ts",
  "src/modules/templates/response-template-definition-concurrency.integration.spec.ts",
  "src/modules/templates/ticket-playbooks/ticket-playbooks-concurrency.integration.spec.ts",
  "src/modules/service-catalog/service-catalog-optimistic-concurrency.integration.spec.ts",
  "src/modules/service-catalog/service-catalog-pagination.integration.spec.ts",
  "src/modules/service-catalog/service-downtime-window-overlap.integration.spec.ts",
  "src/modules/service-catalog/service-category-parent-race.integration.spec.ts",
  "src/modules/service-catalog/service-form-version-immutability.integration.spec.ts",
  "src/modules/service-catalog/service-form-version-activation.integration.spec.ts",
  "src/modules/service-catalog/service-form-version-create.integration.spec.ts",
  "src/modules/config-versioning/apply-catalog-snapshot.integration.spec.ts",
  "src/modules/config-versioning/apply-templates-snapshot.integration.spec.ts",
  "src/modules/sla/sla-write-lock.integration.spec.ts",
  "src/modules/sla/sla-compliance-aggregation.integration.spec.ts",
  "src/modules/audit-log/partitioned-audit-chain.integration.spec.ts",
  "src/modules/audit-log/audit-scope-provenance.integration.spec.ts",
  "src/modules/security/step-up-policy.integration.spec.ts",
  "src/modules/privacy/retention/retention.integration.spec.ts",
  "src/modules/privacy/anonymization/anonymization.integration.spec.ts",
  "src/modules/privacy/export/export.integration.spec.ts",
  // W3.48 (BA-privacy-05): the deletion manifest against the real database - the
  // intent and the row commit together, an export says EXPIRED only after the
  // unlink, one lease has one owner, and a give-up stays visible as FAILED.
  "src/modules/privacy/deletion/privacy-deletion.integration.spec.ts",
  // W3.50 (BA-privacy-07): the session records what the verified token proved, the
  // confirmer reads it back from a real row, and a session written before the
  // column existed never passes the fallback.
  "src/modules/privacy/privacy-identity-confirmer.integration.spec.ts",
  "src/modules/status-page/status-page.integration.spec.ts",
  "src/modules/assets/asset-scope-display.integration.spec.ts",
  "src/modules/assets/asset-hard-delete.integration.spec.ts",
  "src/modules/assets/asset-license-assignment-scope.integration.spec.ts",
  "src/modules/assets/asset-version-cas.integration.spec.ts",
  "src/modules/assets/asset-relations-concurrency.integration.spec.ts",
  "src/modules/assets/asset-unique-attributes.integration.spec.ts",
  "src/modules/assets/asset-import-apply.integration.spec.ts",
  "src/modules/assets/asset-business-audit.integration.spec.ts",
  "src/modules/assets/asset-operations-metrics.integration.spec.ts",
  "src/modules/assets/transfers/asset-transfer-template-version.integration.spec.ts",
  "src/modules/assets/asset-ticket-primary-invariant.integration.spec.ts",
  "src/modules/assets/directory/asset-directory-sync-lease.integration.spec.ts",
  "src/modules/assets/asset-scheduler-reconciliation.integration.spec.ts",
  "src/modules/assets/reminders/asset-reminder-email-delivery.integration.spec.ts",
  "src/modules/ops-health/ops-alert.engine.integration.spec.ts",
  // W7.61 (BA-search-07): EXPLAIN evidence for the two `contains` scans of
  // `GET /search` (directory and knowledge-base title).
  "src/modules/search/search-query-plan.integration.spec.ts",
  // W7.81 (BA-knowledge-base-07): the article rating totals under concurrent votes and after a user cascade.
  "src/modules/knowledge-base/knowledge-feedback-concurrency.integration.spec.ts",
  // W7.82 (BA-knowledge-base-08): one reply, one draft — the reply lock and the all-or-nothing draft write.
  "src/modules/knowledge-base/knowledge-from-reply-atomicity.integration.spec.ts",
  // W7.83 (BA-knowledge-base-09): the placement predicate and the placement+change-log transaction.
  "src/modules/knowledge-base/knowledge-placement-atomicity.integration.spec.ts",
  // W7.84 (BA-knowledge-base-10): the archive guard against a parallel placement of the same category.
  "src/modules/knowledge-base/knowledge-category-archive-race.integration.spec.ts",
  // W7.86 (BA-knowledge-base-13): the review-reminder schedule comes back after Redis loses it.
  "src/modules/knowledge-base/knowledge-scheduler-reconciliation.integration.spec.ts",
  // W7.88 (BA-knowledge-base-15): the delete tombstone - cascade, audit entry, refused live article.
  "src/modules/knowledge-base/knowledge-delete-tombstone.integration.spec.ts",
  // W7.89 (BA-knowledge-base-16): the view flush is idempotent and never invents viewers.
  "src/modules/knowledge-base/portal/knowledge-view-flush-idempotency.integration.spec.ts",
  "src/modules/knowledge-base/portal/knowledge-comment-resolution.integration.spec.ts",
  // W7.94 (BA-reports-04): the schedule limit is consumed inside one locked transaction.
  "src/modules/reports/schedules/report-schedule-limit.integration.spec.ts",
  // W7.95 (BA-reports-05): schedule admin writes match on the version the editor loaded.
  "src/modules/reports/schedules/report-schedule-version.integration.spec.ts",
  // W7.96 (BA-reports-06): a schedule mutation/run finalization and its audit row share one transaction.
  "src/modules/reports/schedules/report-schedule-audit-atomicity.integration.spec.ts",
  // W7.97 (BA-reports-07): deleting a schedule detaches its run log instead of cascading it away.
  "src/modules/reports/schedules/report-schedule-run-tombstone.integration.spec.ts",
  // W7.98 (BA-reports-08): the five-minute sweep restores its own Redis registration after a flush.
  "src/modules/reports/schedules/report-schedules.scheduler-reconciliation.integration.spec.ts",
  // W7.99 (BA-reports-09): SMTP accepted + lost SENT mark never becomes a second scheduled e-mail.
  "src/modules/reports/schedules/report-schedule-delivery-crash-window.integration.spec.ts",
  // W1.5 (BA-xcut-08): the destructive demo CLI — operator audit, retained referenced assets, no completion row on rollback.
  "src/cli/cli-demo-inventory.integration.spec.ts",
  // W9.6 (BA-health-06): the real PostgreSQL migration ledger must satisfy the
  // readiness sentinel; missing metadata, a rolled-back/current migration, or any
  // pending migration fails closed. The successful path also runs the required
  // AppSetting write/read/rollback query against the migrated application schema.
  "src/modules/health/schema-compatibility-probe.integration.spec.ts",
  // W1.10 (BA-xcut-12): /health/ready must prove a write, not a SELECT — the probe
  // writes, reads back and rolls back against the real table, leaves no row, and a
  // READ ONLY transaction (the read-only replica from the finding) fails it.
  "src/modules/health/database-write-probe.integration.spec.ts",
  // W9.1 (BA-health-01): real PostgreSQL statement cancellation and a real Redis
  // blocked-command cancellation/recovery plus an isolated BullMQ write/read/cleanup.
  "src/modules/health/health-probe-cancellation.integration.spec.ts",
  // W9.10 (BA-health-10): actual Nest HTTP response delivery over real PostgreSQL/Redis,
  // locked-write cancellation, bounded pool state, queue cleanup and repeated socket cancellation.
  "src/modules/health/health-controller.integration.spec.ts",
  // W9.7 (BA-health-07): real Redis SET/TTL/GET/DEL, BullMQ, application Pub/Sub
  // and Socket.IO PSUBSCRIBE/room-channel echo, all under isolated namespaces.
  "src/modules/health/redis-capability-matrix.integration.spec.ts",
  // W1.10 found these seven already dormant: written, committed, and never executed
  // because this runner only runs what is listed here. They are registered as-is —
  // making each one's proof real is the package that owns it, not this list.
  "src/modules/authentication/passkey-clone-revocation.integration.spec.ts",
  "src/modules/change-log/change-log-actor.integration.spec.ts",
  "src/modules/change-log/change-log-append-only.integration.spec.ts",
  "src/modules/change-log/change-log-correlation.integration.spec.ts",
  "src/modules/settings/settings-dependent-reset-history.integration.spec.ts",
  "src/modules/settings/settings-request-correlation.integration.spec.ts",
  "src/modules/sla/sla-admin-read-scope.integration.spec.ts",
  // W1.12 (BA-xcut-16): an admin config change committed on one instance must reach a
  // socket connected to another — two Socket.IO servers plus the real Redis adapter
  // and the real pub/sub channel. Unit specs can prove the message format; only two
  // live instances can prove it crosses the process boundary.
  "src/common/admin-realtime/admin-config-realtime.cross-instance.integration.spec.ts",
  // W7.106 (BA-reports-16): one „send now” command, one run — the unique command key under a concurrent burst.
  "src/modules/reports/schedules/report-schedule-run-now-idempotency.integration.spec.ts",
  // W2.22 (BA-users-03): a deactivation/link/unlink commits its cutoff and its
  // revocations with the transition, or not at all.
  "src/modules/users/account-security-boundary.integration.spec.ts",
  // W2.23 (BA-security-02): a registry outage leaves every target unusable, a
  // failed block rolls back whole, and both are reported as PARTIAL.
  "src/modules/security/bulk-password-reset.integration.spec.ts",
  // W2.24 (BA-security-03): an audit outage keeps the event, recovery writes
  // exactly one correlated entry, and the intent lives in the caller transaction.
  "src/common/privileged-audit/privileged-audit.integration.spec.ts",
  // W2.53 (BA-security-09): the no-MFA step-up branch refuses before the settings
  // batch and before the audit entry — proved against the real settings tables.
  "src/modules/security/security-rate-limits.integration.spec.ts",
  // W2.53 (BA-security-09): the marker with its real adapters — one of two concurrent
  // consumers wins, and a purpose/role/credential epoch change fails closed.
  "src/modules/security/step-up-marker-race.integration.spec.ts",
  // W2.29 (BA-rbac-01): a preview older than another administrator's commit is
  // refused by the baseline compare-and-swap — no row, no audit entry.
  "src/modules/rbac/role-permission-preview-cas.integration.spec.ts",
  // W2.31 (BA-rbac-03): the impact preview evaluates each assignment in its own
  // OU/service scope and names that scope in the report.
  "src/modules/rbac/role-permission-preview-scope.integration.spec.ts",
  // W2.32 (BA-rbac-05): the holder fence commits with the role write, the drop
  // intent is a durable outbox row, and a failed cache notice never leaves the
  // removed permission effective.
  "src/modules/rbac/role-holders-invalidation.integration.spec.ts",
  // W2.33 (BA-rbac-06): the preview counts distinct people, keeps the grant
  // count next to it, and spends at most one sample row per person.
  "src/modules/rbac/role-permission-preview-distinct-users.integration.spec.ts",
  // W2.58 (BA-organizational-units-04): the database itself refuses a
  // distinguished name that differs only by case — two concurrent requests
  // leave exactly one row, and the violation maps to the domain conflict.
  "src/modules/organizational-units/organizational-unit-dn-case-identity.integration.spec.ts",
  // W2.59 (BA-organizational-units-03): the tree-wide advisory lock really blocks
  // a second writer — the waiting edit decides against committed state and is
  // refused as stale, and parallel ancestor/descendant writes never leave a
  // parent/path/DN combination no single state produced.
  "src/modules/organizational-units/organizational-unit-hierarchy-concurrency.integration.spec.ts",
  // W2.60 (BA-organizational-units-05): the authzVersion fence and the outbox
  // message commit with the mapping/delete, a failed delivery stays retryable,
  // and the loader never serves the cached context of the old unit.
  "src/modules/organizational-units/organizational-unit-principal-invalidation.integration.spec.ts",
  // W2.61 (BA-groups-09): keyset pagination over the group join, a scoped total,
  // a scope that never reads a foreign row, and the bounded member preview.
  "src/modules/groups/group-list-pagination.integration.spec.ts",
  // W2.62 (BA-groups-10): an identical PATCH must leave `updatedAt` and the
  // audit log alone — only the database can prove Prisma did not touch them.
  "src/modules/groups/group-update-noop.integration.spec.ts",
  // W2.63 (BA-organizational-units-08): the keyset page has to be stable on real
  // rows — the rows are only ranked correctly by the database.
  "src/modules/organizational-units/organizational-unit-user-paging.integration.spec.ts",
  // W2.64 (BA-organizational-units-09): `updatedAt` and the catalogue revision
  // are column/row facts — only a database can show they did not move.
  "src/modules/organizational-units/organizational-unit-update-noop.integration.spec.ts",
]);

export function buildDatabaseName(index, spec) {
  const slug = path
    .basename(spec)
    .replace(/[^a-z0-9]+/giu, "_")
    .replace(/^_|_$/gu, "")
    .slice(0, 32);
  return `it_${process.pid}_${index}_${slug}`.toLowerCase();
}

export function withDatabaseName(connectionString, databaseName) {
  if (!/^[a-z0-9_]+$/u.test(databaseName))
    throw new Error("nesigurno ime integration baze");
  const url = new URL(connectionString);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

function quoteIdentifier(value) {
  if (!/^[a-z0-9_]+$/u.test(value))
    throw new Error("nesiguran PostgreSQL identifier");
  return `"${value}"`;
}

function runJest(spec, databaseUrl) {
  const jest = path.resolve("node_modules/jest/bin/jest.js");
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [jest, "--runInBand", "--runTestsByPath", spec],
      {
        stdio: "inherit",
        env: { ...process.env, PRIVACY_IT_DATABASE_URL: databaseUrl },
      },
    );
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `${spec} nije prošao (exit=${code ?? "null"}, signal=${signal ?? "none"})`,
          ),
        );
    });
  });
}

export async function runIsolatedIntegration(
  connectionString,
  specs = integrationSpecs,
) {
  const base = new URL(connectionString);
  const templateName = base.pathname.replace(/^\//u, "");
  if (!/^[a-zA-Z0-9_]+$/u.test(templateName))
    throw new Error("DATABASE_URL mora imati sigurno ime baze");
  const adminUrl = new URL(connectionString);
  adminUrl.pathname = "/postgres";
  const admin = new Client({
    connectionString: adminUrl.toString(),
    connectionTimeoutMillis: 5_000,
  });
  await admin.connect();
  try {
    /*
      W1.10 (`BA-xcut-12`): a failing suite used to abort the whole run, so the job
      reported exactly one problem per ~27 minutes and the suites after it were never
      even attempted — the same "the report says less than the truth" shape as the
      dormant-spec slip that started this. Every suite now runs, each in its own
      database, and the failures are summarised together at the end. The exit code
      still decides the job: one failure fails the run.
    */
    const failures = [];
    for (const [index, spec] of specs.entries()) {
      const databaseName = buildDatabaseName(index + 1, spec);
      const identifier = quoteIdentifier(databaseName);
      try {
        await admin.query(
          `CREATE DATABASE ${identifier} TEMPLATE ${quoteIdentifier(templateName)}`,
        );
        console.log(
          `\n=== isolated integration: ${spec} (${databaseName}) ===`,
        );
        await runJest(spec, withDatabaseName(connectionString, databaseName));
      } catch (error) {
        failures.push({
          spec,
          message: error instanceof Error ? error.message : String(error),
        });
        console.log(`\n!!! isolated integration FAILED: ${spec}`);
      } finally {
        await admin.query(`DROP DATABASE IF EXISTS ${identifier} WITH (FORCE)`);
      }
    }
    if (failures.length > 0) {
      console.log(
        `\n✗ isolated PostgreSQL integration: ${specs.length - failures.length}/${specs.length} proslo, ${failures.length} palo:`,
      );
      for (const failure of failures)
        console.log(`  - ${failure.spec}: ${failure.message}`);
      throw new Error(
        `isolated integration: ${failures.length} od ${specs.length} suiteova nije proslo`,
      );
    }
  } finally {
    await admin.end();
  }
  console.log(
    `✓ isolated PostgreSQL integration: ${specs.length}/${specs.length} suiteova`,
  );
}

async function main() {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) throw new Error("DATABASE_URL je obavezan");
  await runIsolatedIntegration(connectionString);
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(`Isolated integration: PROBLEM — ${error.message}`);
    process.exit(1);
  });
}
