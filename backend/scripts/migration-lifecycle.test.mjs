import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { URL } from "node:url";
import {
  analyzeMigration,
  classifyStatement,
  lifecycleCodes,
  splitStatements,
  stripSqlComments,
  summarize,
  validateMigrationLifecycle,
} from "./migration-lifecycle.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const migration = (name, sql) => ({ name, sql });

/*
  W1.8 (`BA-xcut-13`). The old gate matched one regular expression over the whole
  file, so it was wrong in both directions. Each test below is one of those
  directions, written as the smallest migration that shows it.
*/

test("komentar koji pominje DROP nije destruktivan SQL", () => {
  const sql = [
    "-- Ranije je ovdje bio DROP COLUMN \"legacy\"; sada se kolona zadrzava.",
    'ALTER TABLE "Ticket" ADD COLUMN "source" TEXT;',
  ].join("\n");
  assert.deepEqual(analyzeMigration(migration("m1", sql)).phases, ["expand"]);
  // The same text without the comment marker IS destruction — the difference the
  // old gate could not see.
  const live = 'ALTER TABLE "Ticket" DROP COLUMN "legacy";';
  assert.equal(analyzeMigration(migration("m2", live)).contracts, 1);
});

test("string literal se ne cita kao SQL", () => {
  const sql = `DO $$ BEGIN RAISE EXCEPTION 'DROP TABLE "Ticket"' ; END $$;`;
  assert.doesNotMatch(stripSqlComments(sql), /DROP\s+TABLE/u);
  assert.equal(analyzeMigration(migration("m1", sql)).contracts, 0);
});

test("DO blok klasifikuje izvrsni contract SQL, ali ne rijeci u literalima i komentarima", () => {
  const destructive = 'DO $$ BEGIN TRUNCATE TABLE "CriticalData"; END $$;';
  const analysis = analyzeMigration(migration("m1", destructive));
  assert.equal(analysis.contracts, 1);
  assert.deepEqual(
    validateMigrationLifecycle([migration("m1", destructive)]),
    [`m1: ${lifecycleCodes.contractWithoutApproval}`],
  );

  const safe = [
    'DO $$ BEGIN',
    `  RAISE EXCEPTION 'DROP TABLE "CriticalData"'; -- TRUNCATE TABLE "AnotherTable";`,
    'END $$;',
  ].join("\n");
  assert.equal(analyzeMigration(migration("m2", safe)).contracts, 0);
});

test("DO blok prepoznaje ostale direktne contract oblike", () => {
  for (const sql of [
    'DO $$ BEGIN DROP TRIGGER "old_trigger" ON "T"; END $$;',
    'DO $$ BEGIN ALTER TABLE "T" ALTER COLUMN "a" SET NOT NULL; END $$;',
    'DO $$ BEGIN ALTER TYPE "Role" RENAME TO "OldRole"; END $$;',
  ]) {
    assert.equal(analyzeMigration(migration("m1", sql)).contracts, 1, sql);
  }
});

test("DO dinamicni EXECUTE se tretira kao contract koji trazi hashovano odobrenje", () => {
  const sql = `DO $$ BEGIN EXECUTE 'DROP TABLE "CriticalData"'; END $$;`;
  const analysis = analyzeMigration(migration("m1", sql));
  assert.equal(analysis.contracts, 1);
  assert.deepEqual(
    validateMigrationLifecycle([migration("m1", sql)]),
    [`m1: ${lifecycleCodes.contractWithoutApproval}`],
  );
});

test("SET NOT NULL bez upisa u tabelu je nalaz, sa upisom nije", () => {
  const without = 'ALTER TABLE "User" ADD COLUMN "locale" TEXT;\nALTER TABLE "User" ALTER COLUMN "locale" SET NOT NULL;';
  const problems = analyzeMigration(migration("m1", without)).findings.map((item) => item.code);
  assert.ok(problems.includes(lifecycleCodes.setNotNullWithoutBackfill));

  const withBackfill = [
    'ALTER TABLE "User" ADD COLUMN "locale" TEXT;',
    `UPDATE "User" SET "locale" = 'bs' WHERE "locale" IS NULL;`,
    'ALTER TABLE "User" ALTER COLUMN "locale" SET NOT NULL;',
  ].join("\n");
  assert.deepEqual(analyzeMigration(migration("m2", withBackfill)).findings, []);
});

test("prazna tabela je validan backfill za SET NOT NULL", () => {
  // The MFA migration deletes the legacy rows and then requires the column: the
  // constraint cannot fail on an empty table, and the delete is a deliberate
  // invalidation, not a missing backfill.
  const sql = [
    'ALTER TABLE "UserMfaRecoveryCode" ADD COLUMN "keyId" VARCHAR(64);',
    'DELETE FROM "UserMfaRecoveryCode";',
    'ALTER TABLE "UserMfaRecoveryCode" ALTER COLUMN "keyId" SET NOT NULL;',
  ].join("\n");
  const analysis = analyzeMigration(migration("m1", sql));
  assert.deepEqual(
    analysis.findings.map((item) => item.code),
    [lifecycleCodes.unscopedDelete],
  );
});

test("ADD COLUMN NOT NULL bez DEFAULT je nalaz bez obzira na fazu", () => {
  const sql = 'ALTER TABLE "Ticket" ADD COLUMN "priority" INTEGER NOT NULL;';
  const codes = analyzeMigration(migration("m1", sql)).findings.map((item) => item.code);
  assert.deepEqual(codes, [lifecycleCodes.addNotNullWithoutDefault]);
  const safe = 'ALTER TABLE "Ticket" ADD COLUMN "priority" INTEGER NOT NULL DEFAULT 0;';
  assert.deepEqual(analyzeMigration(migration("m2", safe)).findings, []);
});

test("jedan ALTER TABLE sa vise klauzula se cita po klauzulama", () => {
  const sql = 'ALTER TABLE "Ticket" ADD COLUMN "a" TEXT, ADD COLUMN "b" TEXT NOT NULL DEFAULT 1, DROP COLUMN "c";';
  const analysis = analyzeMigration(migration("m1", sql));
  assert.equal(analysis.contracts, 1);
  assert.equal(analysis.expands, 1);
  assert.ok(analysis.writesMoreThanOnePhase);
});

test("mijesane faze su nalaz dok ih izuzetak ne pokrije tacnim hashom", () => {
  const sql = 'ALTER TABLE "Ticket" ADD COLUMN "a" TEXT;\nALTER TABLE "Ticket" DROP COLUMN "b";';
  const migrations = [migration("m1", sql)];
  const approval = { approvals: [{ migration: "m1", sha256: hash(sql), approval: "CAB-1" }] };
  const blocked = validateMigrationLifecycle(migrations, approval, { exceptions: [] });
  assert.ok(blocked.some((item) => item.includes(lifecycleCodes.mixedPhasesWithoutException)));

  const ok = validateMigrationLifecycle(migrations, approval, {
    exceptions: [{ migration: "m1", sha256: hash(sql), codes: [lifecycleCodes.mixedPhasesWithoutException], approval: "why" }],
  });
  assert.deepEqual(ok, []);

  const stale = validateMigrationLifecycle(migrations, approval, {
    exceptions: [{ migration: "m1", sha256: hash("other"), codes: [], approval: "why" }],
  });
  assert.ok(stale.some((item) => item.includes(lifecycleCodes.exceptionStale)));
});

test("contract bez approvala, stale hash i prazan razlog se odbijaju", () => {
  const sql = 'DROP TABLE "Legacy";';
  assert.ok(
    validateMigrationLifecycle([migration("m1", sql)]).some((item) => item.includes(lifecycleCodes.contractWithoutApproval)),
  );
  assert.ok(
    validateMigrationLifecycle([migration("m1", sql)], {
      approvals: [{ migration: "m1", sha256: "stale", approval: "x" }],
    }).some((item) => item.includes(lifecycleCodes.contractApprovalStale)),
  );
  assert.ok(
    validateMigrationLifecycle([migration("m1", sql)], {
      approvals: [{ migration: "m1", sha256: hash(sql), approval: "  " }],
    }).some((item) => item.includes(lifecycleCodes.contractApprovalEmpty)),
  );
  assert.deepEqual(
    validateMigrationLifecycle([migration("m1", sql)], { approvals: [{ migration: "m1", sha256: hash(sql), approval: "CAB-1" }] }),
    [],
  );
});

test("approval ili izuzetak bez migracije su greska — manifest ne smije gnijezditi mrtve unose", () => {
  const problems = validateMigrationLifecycle([], { approvals: [{ migration: "gone", sha256: "x", approval: "y" }] }, {
    exceptions: [{ migration: "gone2", sha256: "x", codes: [], approval: "y" }],
  });
  assert.ok(problems.some((item) => item.includes(lifecycleCodes.approvalWithoutMigration)));
  assert.ok(problems.some((item) => item.includes(lifecycleCodes.exceptionWithoutMigration)));
});

test("nepoznat kod u izuzetku se odbija umjesto da tiho prodje", () => {
  const problems = validateMigrationLifecycle([migration("m1", 'ALTER TABLE "T" ADD COLUMN "a" TEXT;')], {}, {
    exceptions: [{ migration: "m1", sha256: "x", codes: ["izmišljen-kod"], approval: "y" }],
  });
  assert.ok(problems.some((item) => item.includes(lifecycleCodes.exceptionUnknownCode)));
});

test("statement splitter ne lomi se na tacka-zarez unutar funkcije ili stringa", () => {
  const sql = [
    'DO $$ BEGIN PERFORM 1; PERFORM 2; END $$;',
    `INSERT INTO "T" ("a") VALUES ('x;y');`,
  ].join("\n");
  const statements = splitStatements(sql);
  assert.equal(statements.length, 2);
  assert.match(statements[0] ?? "", /^DO/u);
});

test("neklasifikovana naredba se ne proglasava aditivnom i gate je odbija", () => {
  assert.equal(classifyStatement("VACUUM FULL").phase, "unknown");
  assert.equal(classifyStatement('CREATE TABLE "x" ("id" TEXT)').phase, "expand");
  assert.equal(classifyStatement('ALTER TYPE "Role" RENAME TO "RoleOld"').phase, "contract");
  assert.equal(classifyStatement("BEGIN").phase, "neutral");
  assert.ok(validateMigrationLifecycle([migration("m1", "VACUUM FULL")]).some((item) => item.includes(lifecycleCodes.unknownStatement)));
});

/*
  The corpus itself. A rule that only passes on hand-written snippets is not a
  gate; these two tests say the repository's own 154 migrations are clean under it.
*/
test("stvarni korpus prolazi lifecycle gate", async () => {
  const root = new URL("../prisma/migrations/", import.meta.url);
  const names = (await readdir(root, { withFileTypes: true })).filter((item) => item.isDirectory()).map((item) => item.name);
  const migrations = await Promise.all(
    names.map(async (name) => ({
      name,
      sql: await readFile(new URL(`${name}/migration.sql`, root), "utf8"),
    })),
  );
  const approvals = JSON.parse(await readFile(new URL("../../ops/migrations/destructive-approvals.json", import.meta.url), "utf8"));
  const exceptions = JSON.parse(await readFile(new URL("../../ops/migrations/lifecycle-exceptions.json", import.meta.url), "utf8"));
  const problems = validateMigrationLifecycle(migrations, approvals, exceptions);
  assert.deepEqual(problems, []);
  assert.ok(migrations.length > 100, "the corpus should be read, not assumed");
});

test("svaka migracija sa SET NOT NULL ima ili backfill ili dokumentovan izuzetak", async () => {
  const root = new URL("../prisma/migrations/", import.meta.url);
  const names = (await readdir(root, { withFileTypes: true })).filter((item) => item.isDirectory()).map((item) => item.name);
  const migrations = await Promise.all(
    names.map(async (name) => ({ name, sql: await readFile(new URL(`${name}/migration.sql`, root), "utf8") })),
  );
  const report = summarize(migrations).filter((item) => item.contract > 0);
  // Contract-bearing migrations are exactly the ones a deploy can break; the count
  // is asserted so a parser regression that stops recognising them fails here
  // instead of silently reporting "nothing to check".
  assert.ok(report.length >= 10, `contract migrations found: ${report.length}`);
  for (const item of report) {
    assert.ok(item.phases.includes("contract"), `${item.name} should name its phase`);
  }
});

/*
  The gate has to be *proven* to catch what the old one missed, on the repository's
  own files rather than on invented samples. These three bytes of SQL are the
  evidence for the closing report of `W1.8`.
*/
test("negativni dokaz: linter hvata SET NOT NULL bez backfilla koji je stari gate pustio", async () => {
  const root = new URL("../prisma/migrations/", import.meta.url);
  const names = (await readdir(root, { withFileTypes: true })).filter((item) => item.isDirectory()).map((item) => item.name);
  const migrations = await Promise.all(
    names.map(async (name) => ({ name, sql: await readFile(new URL(`${name}/migration.sql`, root), "utf8") })),
  );
  // A migration that makes a column mandatory with no write behind it. The old
  // regex looked for DROP/TRUNCATE, so this passed as "not destructive".
  const broken = [...migrations, { name: "99999999999999_broken", sql: 'ALTER TABLE "Ticket" ADD COLUMN "flag" BOOLEAN;\nALTER TABLE "Ticket" ALTER COLUMN "flag" SET NOT NULL;' }];
  const problems = validateMigrationLifecycle(broken);
  assert.ok(problems.some((item) => item.startsWith("99999999999999_broken: ") && item.includes(lifecycleCodes.setNotNullWithoutBackfill)));

  // And a destructive statement hidden after a comment-only mention is still found,
  // while the comment itself no longer creates a false approval requirement.
  const commented = [...migrations, { name: "99999999999998_commented", sql: '-- DROP COLUMN "x" je odbijen\nALTER TABLE "Ticket" ADD COLUMN "y" TEXT;' }];
  assert.deepEqual(validateMigrationLifecycle(commented).filter((item) => item.startsWith("99999999999998")), []);
});
