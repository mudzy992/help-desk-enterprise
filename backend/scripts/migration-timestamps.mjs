#!/usr/bin/env node
/* global console */
/*
  W1.9 (`BA-xcut-14`): the migration timestamp is a sequence number, not a wish.

  Prisma orders migrations by the **directory name, lexicographically**, and
  `_prisma_migrations` records the order they ran in. So the 14-digit prefix is the
  release order of the schema, and everything downstream inherits it: the schema
  sentinel in readiness, the rehearsal order in CI, and every reading of "which
  migration came after which".

  What the audit found (2026-10-24) was that the prefix had drifted into the future
  — up to 2027-10 — so a timestamp no longer said when a migration was written. What
  the original corpus baseline (2026-10-29) was worse than that, and worse than
  the audit knew:

    * **105 of 154** original migrations carried a date in the future (up to
      2028-01-17); the recorded baseline now carries two explicitly approved
      exceptions: W1.17 at `20280118120000` and W1.20 at `20280119120000`;
    * **two of them carry an impossible time** — `20271130240000` and
      `20271130250000` are "24:00:00" and "25:00:00", which no clock produces;
    * **two pairs share one prefix** — `20260910200000` and `20260911210000` each
      have two migrations, so the "order" between those four is decided by the
      rest of the directory name, i.e. by the English words in it;
    * the previous newest prefix was `20280117120000`, so an ordinary migration
      written *today* had nowhere to sort after it; only the exact W1.17 migration
      `20280118120000_w117_cli_operation_checkpoints` is exempted, by recorded owner
      approval. Every other new future prefix remains rejected.

  A linter cannot rewrite history: renaming a migration that is already applied on
  a real database is a correctness bug, not a cleanup. So this gate does what the
  audit asked for and one thing more:

    * **the past cannot be back-dated or rewritten** — an existing prefix is
      frozen by a snapshot file, and a changed prefix fails the gate with the exact
      pair of names;
    * **the future cannot grow silently** — a *new* migration may not be
      future-dated except for exact, code-pinned, owner-approved names recorded in
      the baseline; any different future prefix fails;
    * **the format is enforced** — 14 digits, a real calendar date and a real time
      (`00`–`23` hours), unique prefix;
    * **the release order is a checked-in list** — `ops/migrations/order.json`
      holds the exact order Prisma will use, so a reorder is a visible diff.

  The baseline numbers and each owner-approved exception are deliberately recorded,
  not hidden. W1.20 is the only additional exception authorized for its additive
  recent-log table; it does not authorize later future prefixes. No applied
  migration may be relabelled to manufacture an earlier slot.
*/
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const prefixPattern = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})_/u;

export const approvedFuturePrefixExceptions = Object.freeze([
  Object.freeze({
    migration: "20280118120000_w117_cli_operation_checkpoints",
    prefix: "20280118120000",
    previousLatest: "20280117120000_w386_audit_webhook_bigint_counters",
    approvedAt: "2026-10-29",
    deploymentApproved: false,
  }),
  Object.freeze({
    migration: "20280119120000_w120_recent_request_log",
    prefix: "20280119120000",
    previousLatest: "20280118120000_w117_cli_operation_checkpoints",
    approvedAt: "2026-12-17",
    deploymentApproved: false,
  }),
]);

// Kept as the original named approval for callers/tests that refer specifically to W1.17.
export const approvedFuturePrefixException = approvedFuturePrefixExceptions[0];

export const timestampCodes = Object.freeze({
  malformed: "timestamp-nije-14-cifara-datum-vrijeme",
  invalidDate: "timestamp-nije-stvarni-datum",
  invalidTime: "timestamp-nije-stvarno-vrijeme",
  duplicatePrefix: "duplikat-prefiksa-redoslijed-nije-deterministican",
  prefixChanged: "postojeci-prefiks-je-promijenjen",
  newMigrationInFuture: "nova-migracija-ima-buduci-timestamp",
  futureCountGrew: "broj-buducih-timestampa-je-porastao",
  futurePrefixExceptionNotExact: "izuzetak-buduceg-prefiksa-nije-tacan",
  futurePrefixExceptionMigrationMissing:
    "migracija-odobrenog-izuzetka-nedostaje",
  orderDrift: "release-redoslijed-se-razlikuje-od-zapisanog",
  orderManifestIncomplete: "release-order-manifest-nedostaje-ili-je-nepotpun",
  newMigrationOutOfOrder: "nova-migracija-ne-sortira-poslije-baselinea",
  acceptanceStale: "baseline-odobrenje-je-zastarjelo-ili-nepotpuno",
  baselineStale: "baseline-pominje-migraciju-koje-nema",
});

/**
 * Parses the 14-digit prefix. Returns `null` when it is not 14 digits, and
 * `{ valid: false, reason }` when the digits are not a real date and time — the
 * distinction matters: `20271130240000` is 14 digits and passes every lexical
 * check, and is still not a moment.
 */
/**
 * The part after the 14 digits — what the migration *is*. The baseline is keyed by
 * this instead of the full name, because the prefix is part of the name: keyed by
 * name, "someone changed the prefix of an applied migration" would only look like a
 * migration that disappeared and another that appeared.
 */
export function migrationSuffix(name) {
  const match = prefixPattern.exec(name);
  return match === null ? name : name.slice(14);
}

export function parseMigrationPrefix(name) {
  const match = prefixPattern.exec(name);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match
    .slice(1, 7)
    .map(Number);
  if (month < 1 || month > 12)
    return { prefix: name.slice(0, 14), valid: false, reason: "month" };
  if (day < 1 || day > 31)
    return { prefix: name.slice(0, 14), valid: false, reason: "day" };
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return { prefix: name.slice(0, 14), valid: false, reason: "day" };
  }
  if (hour > 23)
    return { prefix: name.slice(0, 14), valid: false, reason: "hour", hour };
  if (minute > 59)
    return { prefix: name.slice(0, 14), valid: false, reason: "minute" };
  if (second > 59)
    return { prefix: name.slice(0, 14), valid: false, reason: "second" };
  return {
    prefix: name.slice(0, 14),
    valid: true,
    instant: Date.UTC(year, month - 1, day, hour, minute, second),
    // Midnight of the day the migration claims, which is what "future-dated" means
    // for a prefix whose time part is only ever a tie-breaker.
    day: Date.UTC(year, month - 1, day),
  };
}

/**
 * The whole check, as a pure function, so the rules can be pinned without touching
 * the repository (`migration-timestamps.test.mjs`).
 *
 * @param migrations   directory names, in the order Prisma will use them
 * @param baseline     `ops/migrations/timeline-baseline.json`
 * @param order        `ops/migrations/order.json`
 * @param now          the reference instant ("future" is relative to it)
 */
export function validateMigrationTimestamps(
  migrations,
  baseline = {},
  order = {},
  now = Date.now(),
) {
  const problems = [];
  const parsed = new Map();
  const byPrefix = new Map();

  for (const name of migrations) {
    const result = parseMigrationPrefix(name);
    if (result === null) {
      problems.push(`${name}: ${timestampCodes.malformed}`);
      continue;
    }
    parsed.set(name, result);
    if (!result.valid) {
      problems.push(
        `${name}: ${timestampCodes.invalidTime} (${result.reason})`,
      );
      continue;
    }
    if (!byPrefix.has(result.prefix)) byPrefix.set(result.prefix, []);
    byPrefix.get(result.prefix).push(name);
  }

  for (const [prefix, names] of byPrefix) {
    if (names.length > 1) {
      // One problem per *extra* name, so a pre-existing collision can be accepted by
      // migration name like every other defect, instead of as an anonymous prefix.
      const [first, ...rest] = names;
      for (const name of rest) {
        problems.push(
          `${name}: ${timestampCodes.duplicatePrefix} (${prefix}, dijeli sa ${first})`,
        );
      }
    }
  }

  /*
    Defects that already exist on applied migrations. A rename would change what
    Prisma has recorded in `_prisma_migrations` on every real database, so the only
    honest options are "accept it by name, with a reason" or "never close the
    finding". The acceptance is by **exact name and code**: a new migration with the
    same defect matches nothing and fails.
  */
  const accepted = new Map(
    (baseline.accepted ?? []).map((item) => [
      `${item.migration}\u0000${item.code}`,
      item,
    ]),
  );
  const usedAccepted = new Set();
  const knownDefects = [];

  const frozen = baseline.prefixes ?? {};
  const baselineDay =
    typeof baseline.takenAt === "string" &&
    /^\d{4}-\d{2}-\d{2}/u.test(baseline.takenAt)
      ? baseline.takenAt.slice(0, 10).replaceAll("-", "")
      : null;
  const recordedExceptionValue = baseline.futurePrefixExceptions;
  const recordedExceptions = Array.isArray(recordedExceptionValue)
    ? recordedExceptionValue
    : [];
  const exceptionPolicyPresent = Object.prototype.hasOwnProperty.call(
    baseline,
    "futurePrefixExceptions",
  );
  const hasApprovedException = approvedFuturePrefixExceptions.some((item) =>
    migrations.includes(item.migration),
  );
  if (exceptionPolicyPresent || hasApprovedException) {
    const exactRecords =
      recordedExceptions.length === approvedFuturePrefixExceptions.length &&
      approvedFuturePrefixExceptions.every((expected, index) => {
        const recorded = recordedExceptions[index];
        const fields = Object.keys(expected);
        return (
          recorded !== null &&
          typeof recorded === "object" &&
          Object.keys(recorded).length === fields.length &&
          fields.every((key) => recorded[key] === expected[key])
        );
      });
    if (!exactRecords) {
      problems.push(
        `${timestampCodes.futurePrefixExceptionNotExact}: baseline must list exactly the owner-approved migrations and prefixes`,
      );
    }
    for (const exception of approvedFuturePrefixExceptions) {
      const exceptionIndex = migrations.indexOf(exception.migration);
      const previousIndex = migrations.indexOf(exception.previousLatest);
      if (
        exceptionIndex < 0 ||
        previousIndex < 0 ||
        previousIndex >= exceptionIndex
      ) {
        problems.push(
          `${timestampCodes.futurePrefixExceptionMigrationMissing}: ${exception.migration} must sort after ${exception.previousLatest}`,
        );
      }
    }
  }
  const today = new Date(now).setUTCHours(0, 0, 0, 0);
  const futureNow = [];
  for (const [name, result] of parsed) {
    if (!result.valid) continue;
    const known = frozen[migrationSuffix(name)];
    if (
      known === undefined &&
      baselineDay !== null &&
      result.prefix.slice(0, 8) < baselineDay
    ) {
      problems.push(
        `${name}: ${timestampCodes.newMigrationOutOfOrder} (${result.prefix.slice(0, 8)} < baseline date ${baseline.takenAt})`,
      );
    }
    if (known !== undefined && known !== result.prefix) {
      // The same migration, a different prefix: Prisma has the old name recorded in
      // `_prisma_migrations` on every database that ran it, and would run it again.
      problems.push(
        `${name}: ${timestampCodes.prefixChanged} (${known} -> ${result.prefix})`,
      );
      continue;
    }
    if (result.day > today) {
      futureNow.push(name);
      if (
        known === undefined &&
        !approvedFuturePrefixExceptions.some(
          (item) => item.migration === name && item.prefix === result.prefix,
        )
      ) {
        // A new future date is rejected unless this exact migration and prefix have
        // an owner-approved, predecessor-fenced exception in the baseline.
        problems.push(
          `${name}: ${timestampCodes.newMigrationInFuture} (${result.prefix})`,
        );
      }
    }
  }
  const allowedFuture = baseline.futureDated?.count ?? 0;
  if (futureNow.length > allowedFuture) {
    problems.push(
      `${timestampCodes.futureCountGrew}: ${futureNow.length} > ${allowedFuture} ` +
        `(${futureNow.filter((name) => frozen[migrationSuffix(name)] === undefined).join(", ") || "nijedna nova"})`,
    );
  }

  const suffixesNow = new Set(migrations.map(migrationSuffix));
  for (const suffix of Object.keys(frozen)) {
    if (!suffixesNow.has(suffix))
      problems.push(
        `${suffix}: ${timestampCodes.baselineStale} (migracija je obrisana)`,
      );
  }

  for (const problem of [...problems]) {
    const [subject, rest] = [
      problem.slice(0, problem.indexOf(": ")),
      problem.slice(problem.indexOf(": ") + 2),
    ];
    if (!subject || !rest) continue;
    for (const code of Object.values(timestampCodes)) {
      const key = `${subject}\u0000${code}`;
      const acceptance = accepted.get(key);
      if (
        rest.startsWith(code) &&
        typeof acceptance?.reason === "string" &&
        acceptance.reason.trim()
      ) {
        knownDefects.push({
          migration: subject,
          code,
          reason: acceptance.reason,
        });
        usedAccepted.add(key);
        problems.splice(problems.indexOf(problem), 1);
        break;
      }
    }
  }
  for (const [key, acceptance] of accepted) {
    if (!usedAccepted.has(key)) {
      problems.push(
        `${acceptance.migration}: ${timestampCodes.acceptanceStale} (${acceptance.code ?? "missing code or reason"})`,
      );
    }
  }

  const recorded = Array.isArray(order.migrations) ? order.migrations : [];
  if (
    !Array.isArray(order.migrations) ||
    recorded.length !== migrations.length
  ) {
    problems.push(
      `${timestampCodes.orderManifestIncomplete}: ${recorded.length} recorded for ${migrations.length} migrations`,
    );
  }
  if (recorded.join("\n") !== migrations.join("\n")) {
    const firstDifference = recorded.findIndex(
      (name, index) => name !== migrations[index],
    );
    const index =
      firstDifference === -1
        ? Math.min(recorded.length, migrations.length)
        : firstDifference;
    problems.push(
      `${timestampCodes.orderDrift} na poziciji ${index + 1}: zapisano "${recorded[index] ?? "—"}", ` +
        `na disku "${migrations[index] ?? "—"}" (regeneriši sa --write-order i pregledaj diff)`,
    );
  }

  return {
    problems,
    knownDefects,
    futureDated: futureNow.length,
    // The next migration must sort *after* the newest existing one and must not be
    // future-dated: those two constraints together are what the finding needs.
    nextMinimumPrefix: migrations.at(-1)?.slice(0, 14) ?? null,
  };
}

/** The order Prisma uses: plain lexicographic sort of the directory names. */
export function prismaOrder(migrations) {
  return [...migrations].sort();
}

export function buildBaseline(migrations, now = Date.now()) {
  const today = new Date(now).setUTCHours(0, 0, 0, 0);
  const prefixes = {};
  let futureDated = 0;
  const future = [];
  for (const name of prismaOrder(migrations)) {
    const result = parseMigrationPrefix(name);
    if (result === null || !result.valid) continue;
    prefixes[migrationSuffix(name)] = result.prefix;
    if (result.day > today) {
      futureDated += 1;
      future.push(name);
    }
  }
  return {
    version: 1,
    // When this snapshot was taken. Everything up to here is history and cannot be
    // relabelled; everything after it is the rule.
    takenAt: new Date(now).toISOString(),
    rule: "existing prefixes are frozen; a new migration must be dated the day it is written, must sort after the newest prefix, and may not share its 14 digits with another migration",
    futureDated: { count: futureDated, migrations: future },
    prefixes,
  };
}

async function main() {
  const root = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../..",
  );
  const migrationRoot = path.join(root, "backend/prisma/migrations");
  const names = (await readdir(migrationRoot, { withFileTypes: true }))
    .filter((item) => item.isDirectory())
    .map((item) => item.name);
  const migrations = prismaOrder(names);
  const baselinePath = path.join(root, "ops/migrations/timeline-baseline.json");
  const orderPath = path.join(root, "ops/migrations/order.json");

  if (process.argv.includes("--write-order")) {
    await writeFile(
      orderPath,
      `${JSON.stringify({ version: 1, migrations }, null, 2)}\n`,
    );
    console.log(
      `✓ zapisan release redoslijed: ${orderPath} (${migrations.length} migracija)`,
    );
    return;
  }

  const baseline = JSON.parse(await readFile(baselinePath, "utf8"));
  const order = JSON.parse(await readFile(orderPath, "utf8"));
  const result = validateMigrationTimestamps(migrations, baseline, order);
  if (result.problems.length > 0) throw new Error(result.problems.join("\n"));
  console.log(
    `✓ migration timeline: ${migrations.length} migracija, ${result.futureDated} još budućih od ` +
      `${baseline.futureDated?.count ?? 0} zamrznutih baselineom, ${approvedFuturePrefixExceptions.length} tačno odobrenih izuzetaka ` +
      `(${result.knownDefects.length} prihvaćenih istorijskih defekata); drugi budući prefiksi nisu dozvoljeni`,
  );
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
