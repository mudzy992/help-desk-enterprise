import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { URL } from "node:url";
import {
  approvedFuturePrefixException,
  approvedFuturePrefixExceptions,
  buildBaseline,
  parseMigrationPrefix,
  prismaOrder,
  timestampCodes,
  validateMigrationTimestamps,
} from "./migration-timestamps.mjs";

/*
  W1.9 (`BA-xcut-14`). The gate exists because the 14-digit prefix is the release
  order of the schema, and it had drifted into the future far enough that a new
  migration written today had nowhere to sort. These tests fix the rules; the two
  corpus tests at the end say the repository currently satisfies them.
*/
const now = Date.UTC(2026, 9, 29); // 2026-10-29
const baselineFor = (migrations) => buildBaseline(migrations, now);
const validateWithOrder = (
  migrations,
  baseline,
  order = { migrations: prismaOrder(migrations) },
  at = now,
) => validateMigrationTimestamps(migrations, baseline, order, at);

test("14 cifara mora biti stvarni datum i stvarno vrijeme", () => {
  assert.equal(parseMigrationPrefix("20260101120000_ok").valid, true);
  // The real corpus holds both of these: 24:00 and 25:00 are not moments.
  assert.equal(
    parseMigrationPrefix("20271130240000_problem_resolution_runs").valid,
    false,
  );
  assert.equal(
    parseMigrationPrefix("20271130250000_problem_target_reminders").valid,
    false,
  );
  assert.equal(parseMigrationPrefix("20260230120000_not_a_day").valid, false);
  assert.equal(parseMigrationPrefix("20261301120000_not_a_month").valid, false);
  // Not 14 digits at all.
  assert.equal(parseMigrationPrefix("2026010112000_short"), null);
  assert.equal(parseMigrationPrefix("init_enterprise_schema"), null);
});

test("novi buduci timestamp je greska, zamrznuti postojeca dug ostaje", () => {
  const migrations = ["20260101090000_a", "20280117120000_z"];
  const baseline = baselineFor(migrations);
  // The snapshot accepts the debt that already exists …
  assert.deepEqual(validateWithOrder(migrations, baseline).problems, []);
  // … and rejects a brand-new migration that claims a later day.
  const withNew = [...migrations, "20270101090000_b"].sort();
  const problems = validateWithOrder(withNew, baseline).problems;
  assert.ok(
    problems.some(
      (item) =>
        item.startsWith("20270101090000_b: ") &&
        item.includes(timestampCodes.newMigrationInFuture),
    ),
  );
});

test("današnji timestamp ostaje dozvoljen uprkos historijskom future-prefiksu; datumi prije baselinea padaju", () => {
  const migrations = ["20260101090000_a", "20280117120000_z"];
  const baseline = baselineFor(migrations);
  const currentDay = [...migrations, "20261029090000_new_written_today"].sort();
  assert.deepEqual(
    validateMigrationTimestamps(
      currentDay,
      baseline,
      { migrations: currentDay },
      now,
    ).problems,
    [],
  );
  const beforeBaseline = [...migrations, "20261028090000_backdated"].sort();
  const problems = validateMigrationTimestamps(
    beforeBaseline,
    baseline,
    { migrations: beforeBaseline },
    now,
  ).problems;
  assert.ok(
    problems.some((item) =>
      item.includes(timestampCodes.newMigrationOutOfOrder),
    ),
  );
});

test("prazan ili nedostajući release-order manifest se odbija", () => {
  const migrations = ["20260101090000_a"];
  const baseline = baselineFor(migrations);
  for (const order of [{}, { migrations: [] }]) {
    const problems = validateMigrationTimestamps(
      migrations,
      baseline,
      order,
      now,
    ).problems;
    assert.ok(
      problems.some((item) =>
        item.includes("release-order-manifest-nedostaje-ili-je-nepotpun"),
      ),
    );
  }
});

test("future-prefix prolaze samo za tačno imenovane i odobrene migracije", () => {
  const exact = approvedFuturePrefixException;
  const migrations = [
    exact.previousLatest,
    exact.migration,
    approvedFuturePrefixExceptions[1].migration,
  ].sort();
  const baseline = baselineFor(migrations);
  baseline.futurePrefixExceptions = approvedFuturePrefixExceptions.map(
    (item) => ({ ...item }),
  );
  assert.deepEqual(validateWithOrder(migrations, baseline).problems, []);

  const arbitrary = [
    ...migrations,
    "20280120120000_w120_another_operation",
  ].sort();
  const arbitraryProblems = validateWithOrder(arbitrary, baseline).problems;
  assert.ok(
    arbitraryProblems.some(
      (item) =>
        item.startsWith("20280120120000_w120_another_operation: ") &&
        item.includes(timestampCodes.newMigrationInFuture),
    ),
  );
  assert.ok(
    arbitraryProblems.some((item) =>
      item.includes(timestampCodes.futureCountGrew),
    ),
  );

  const samePrefixDifferentName = [
    ...migrations,
    "20280118120000_another_migration",
  ].sort();
  const collisionProblems = validateWithOrder(
    samePrefixDifferentName,
    baseline,
  ).problems;
  assert.ok(
    collisionProblems.some((item) =>
      item.includes(timestampCodes.duplicatePrefix),
    ),
  );
  assert.ok(
    collisionProblems.some((item) =>
      item.includes(timestampCodes.newMigrationInFuture),
    ),
  );

  const sameNameDifferentPrefix = [
    exact.previousLatest,
    "20280119120000_w117_cli_operation_checkpoints",
  ].sort();
  const changedProblems = validateWithOrder(
    sameNameDifferentPrefix,
    baseline,
  ).problems;
  assert.ok(
    changedProblems.some((item) => item.includes(timestampCodes.prefixChanged)),
  );

  const unrecordedBaseline = { ...baseline };
  delete unrecordedBaseline.futurePrefixExceptions;
  assert.ok(
    validateWithOrder(migrations, unrecordedBaseline).problems.some((item) =>
      item.includes(timestampCodes.futurePrefixExceptionNotExact),
    ),
  );
});

test("promjena postojeceg prefiksa je greska — istorija se ne relabeluje", () => {
  const baseline = baselineFor(["20260101090000_a"]);
  const problems = validateWithOrder(["20260201090000_a"], baseline).problems;
  assert.ok(
    problems.some((item) => item.includes(timestampCodes.prefixChanged)),
  );
});

test("duplikat prefiksa je prijavljen po imenu, a baseline ga moze prihvatiti tacno", () => {
  const migrations = ["20260101090000_a", "20260101090000_b"];
  const problems = validateWithOrder(
    migrations,
    baselineFor(migrations),
  ).problems;
  assert.equal(problems.length, 1);
  assert.ok(problems[0]?.includes(timestampCodes.duplicatePrefix));

  const baseline = baselineFor(migrations);
  baseline.accepted = [
    {
      migration: "20260101090000_b",
      code: timestampCodes.duplicatePrefix,
      reason: "primijenjeno prije gatea",
    },
  ];
  assert.deepEqual(validateWithOrder(migrations, baseline).problems, []);
  // A different code does not match: acceptance is per defect, not per file.
  baseline.accepted = [
    {
      migration: "20260101090000_b",
      code: timestampCodes.invalidTime,
      reason: "pogrešan kod",
    },
  ];
  const rejected = validateWithOrder(migrations, baseline).problems;
  assert.equal(rejected.length, 2);
  assert.ok(
    rejected.some((item) => item.includes(timestampCodes.duplicatePrefix)),
  );
  assert.ok(
    rejected.some((item) => item.includes(timestampCodes.acceptanceStale)),
  );
});

test("baseline koji pominje migraciju koje nema je greska", () => {
  const problems = validateWithOrder(
    ["20260101090000_a"],
    baselineFor(["20260101090000_a", "20260201090000_gone"]),
  ).problems;
  assert.ok(
    problems.some((item) => item.includes(timestampCodes.baselineStale)),
  );
});

test("redoslijed na disku mora biti zapisani release redoslijed", () => {
  const migrations = ["20260101090000_a", "20260201090000_b"];
  const baseline = baselineFor(migrations);
  assert.deepEqual(
    validateMigrationTimestamps(
      migrations,
      baseline,
      { migrations: [...migrations] },
      now,
    ).problems,
    [],
  );
  const drifted = validateMigrationTimestamps(
    migrations,
    baseline,
    { migrations: [...migrations].reverse() },
    now,
  ).problems;
  assert.ok(drifted.some((item) => item.includes(timestampCodes.orderDrift)));
});

test("Prisma redoslijed je leksikografski, ne numericki", () => {
  // The two prefixes that already collide in the corpus: the tie is broken by the
  // rest of the directory name, which is exactly why it is a finding.
  const order = prismaOrder([
    "20260910200000_ticket_form_version_ref_index",
    "20260910200000_service_onboarding_wizard",
  ]);
  assert.deepEqual(order, [
    "20260910200000_service_onboarding_wizard",
    "20260910200000_ticket_form_version_ref_index",
  ]);
});

test("buildBaseline zamrzava prefikse i broji buduce, sa datumom uzimanja", () => {
  const baseline = buildBaseline(["20260101090000_a", "20280117120000_z"], now);
  assert.equal(baseline.prefixes._a, "20260101090000");
  assert.equal(baseline.futureDated.count, 1);
  assert.equal(baseline.takenAt, "2026-10-29T00:00:00.000Z");
});

/*
  The real corpus. A rule that only passes on invented names is not a gate.
*/
const corpus = async () => {
  const root = new URL("../prisma/migrations/", import.meta.url);
  const names = (await readdir(root, { withFileTypes: true }))
    .filter((item) => item.isDirectory())
    .map((item) => item.name);
  return prismaOrder(names);
};

test("stvarni korpus prolazi timeline gate sa zapisanim baseline-om i redoslijedom", async () => {
  const migrations = await corpus();
  const baseline = JSON.parse(
    await readFile(
      new URL("../../ops/migrations/timeline-baseline.json", import.meta.url),
      "utf8",
    ),
  );
  const order = JSON.parse(
    await readFile(
      new URL("../../ops/migrations/order.json", import.meta.url),
      "utf8",
    ),
  );
  // Evaluate the real corpus at the frozen baseline instant. Otherwise this count
  // shrinks as calendar dates pass, making the CI test fail on a later day without
  // any repository change.
  const baselineInstant = Date.parse(baseline.takenAt);
  const result = validateMigrationTimestamps(
    migrations,
    baseline,
    order,
    baselineInstant,
  );
  assert.deepEqual(result.problems, []);
  assert.ok(migrations.length > 100, "the corpus should be read, not assumed");
  // The debt is recorded, not implied: 105 historical future-dated migrations,
  // plus the exact W1.17 and W1.20 owner-approved exceptions.
  assert.equal(baseline.futureDated.count, 107);
  assert.deepEqual(
    baseline.futurePrefixExceptions,
    approvedFuturePrefixExceptions.map((item) => ({ ...item })),
  );
  assert.equal(migrations.at(-1), approvedFuturePrefixExceptions[1].migration);
  assert.equal(baseline.accepted.length, 4);
  /*
    At the original baseline snapshot, 105 existing valid prefixes were future-dated;
    the exact W1.17 and W1.20 chronology exceptions add two more. The impossible
    24:00/25:00 pair cannot be dated at all, so it remains defects, not future dates.
  */
  assert.equal(result.futureDated, baseline.futureDated.count);
  assert.equal(result.knownDefects.length, 4);
});

test("negativni dokaz: nova buduca migracija i novi duplikat padaju na stvarnom korpusu", async () => {
  const migrations = await corpus();
  const baseline = JSON.parse(
    await readFile(
      new URL("../../ops/migrations/timeline-baseline.json", import.meta.url),
      "utf8",
    ),
  );

  const future = [...migrations, "20290101090000_brand_new"].sort();
  const futureProblems = validateWithOrder(future, baseline).problems;
  assert.ok(
    futureProblems.some((item) =>
      item.includes(timestampCodes.newMigrationInFuture),
    ),
  );

  const baselineDay = baseline.takenAt.slice(0, 10).replaceAll("-", "");
  const currentDay = [
    ...migrations,
    `${baselineDay}090000_new_written_today`,
  ].sort();
  const currentDayProblems = validateMigrationTimestamps(
    currentDay,
    baseline,
    { migrations: currentDay },
    Date.parse(`${baseline.takenAt.slice(0, 10)}T12:00:00Z`),
  ).problems;
  assert.deepEqual(currentDayProblems, []);

  const duplicate = [
    ...migrations,
    `${migrations.at(-1)?.slice(0, 14)}_another`,
  ].sort();
  const duplicateProblems = validateWithOrder(duplicate, baseline).problems;
  assert.ok(
    duplicateProblems.some((item) =>
      item.includes(timestampCodes.duplicatePrefix),
    ),
  );

  const impossible = [
    ...migrations,
    "20261231250000_clock_that_never_was",
  ].sort();
  const timeProblems = validateWithOrder(impossible, baseline).problems;
  assert.ok(
    timeProblems.some((item) => item.includes(timestampCodes.invalidTime)),
  );
});
/*
  The consequence that makes this a P2 and not a style rule: readiness pins one
  migration name (`expectedSchemaMigration`), and Prisma runs in lexicographic
  order. A migration written today with a prefix *older* than that pin lands behind
  it — the schema check passes on an untouched database, and the runbook order the
  release migrator uses no longer matches the order they were written in.
*/
test("sentinel je najnovija migracija po Prisma redoslijedu — i to je ono sto gate stiti", async () => {
  const migrations = await corpus();
  const contract = await readFile(
    new URL(
      "../src/common/database/database-runtime-contract.ts",
      import.meta.url,
    ),
    "utf8",
  );
  const sentinel = /expectedSchemaMigration\s*=\s*\n?\s*'([^']+)'/u.exec(
    contract,
  )?.[1];
  assert.ok(
    sentinel,
    "expectedSchemaMigration must be readable from the contract",
  );
  assert.equal(
    sentinel,
    migrations.at(-1),
    "the readiness pin must be the last migration Prisma runs",
  );

  // The approved W1.20 migration advances the readiness pin; every other migration
  // remains lexicographically before it, and unapproved future prefixes still fail.
  const behind = migrations.filter((name) => name < sentinel).length;
  assert.equal(behind, migrations.length - 1);
});
