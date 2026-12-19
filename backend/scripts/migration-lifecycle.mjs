#!/usr/bin/env node
/* global console */
/*
  W1.8 (`BA-xcut-13`): the expand / backfill / contract lifecycle of a migration.

  The existing `check-migration-policy.mjs` answers one question — "is this
  destructive statement approved?" — with one regular expression over the whole
  file. That expression has two blind spots this module closes:

    * it reads SQL *inside comments*, so a migration that merely explains
      `DROP COLUMN` was treated as destructive (`20260923120000_…`,
      `20260923140000_…`, `20260924120000_…`, `20260924140000_…` all matched on a
      comment alone);
    * it has no idea *in which order* statements run, so a `SET NOT NULL` with no
      backfill before it — the classic way a deploy fails on a non-empty table —
      passed as long as it was not destructive.

  What a migration is allowed to be is a sequence:

    1. expand    — additive only: new table, new nullable column, new index,
                   new type, new constraint on new data;
    2. backfill  — a statement that writes the rows the new shape needs
                   (UPDATE / INSERT / a scoped DELETE);
    3. contract  — the old shape goes away or the new one becomes mandatory
                   (DROP …, TRUNCATE, SET NOT NULL, RENAME, unscoped DELETE).

  Two of those in one file is a *mixed-phase* migration: correct only while the
  previous release is not running against the schema, which is exactly the
  assumption a rolling deploy breaks. Those are allowed only with an explicit
  exception entry, the same way destructive SQL needs an approval.

  Everything here is a pure function over `{ name, sql }` so the rules can be
  pinned by tests that need no database (`migration-lifecycle.test.mjs`).
*/
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

export const lifecycleCodes = Object.freeze({
  contractWithoutApproval: "contract-sql-nema-approval",
  contractApprovalStale: "contract-approval-hash-je-stale",
  contractApprovalEmpty: "contract-approval-razlog-je-prazan",
  approvalWithoutMigration: "approval-nema-migraciju",
  setNotNullWithoutBackfill: "set-not-null-bez-backfilla",
  addNotNullWithoutDefault: "add-not-null-bez-defaulta",
  mixedPhasesWithoutException: "mijesane-faze-bez-izuzetka",
  exceptionStale: "izuzetak-hash-je-stale",
  exceptionUnknownCode: "izuzetak-ima-nepoznat-kod",
  exceptionWithoutMigration: "izuzetak-nema-migraciju",
  unscopedDelete: "unscoped-delete-bez-approvala",
  unknownStatement: "nepoznata-sql-naredba",
});

/**
 * Replaces every comment with whitespace and every literal with `''`, keeping
 * the statement structure and the byte offsets. A linter that reads comments is
 * a linter that lies in both directions: it invents destruction that nobody runs
 * and it misses destruction hidden after a `--` inside a string.
 *
 * Dollar-quoted bodies are *code*, not comments, so they are kept (a `TRUNCATE`
 * guard is a function body); only the literal they quote is blanked.
 */
export function stripSqlComments(sql) {
  let out = "";
  let index = 0;
  const length = sql.length;
  const blank = (text) => text.replace(/[^\n]/gu, " ");
  while (index < length) {
    const char = sql[index];
    const next = sql[index + 1];
    if (char === "-" && next === "-") {
      const end = sql.indexOf("\n", index);
      const stop = end === -1 ? length : end;
      out += blank(sql.slice(index, stop));
      index = stop;
      continue;
    }
    if (char === "/" && next === "*") {
      const end = sql.indexOf("*/", index + 2);
      const stop = end === -1 ? length : end + 2;
      out += blank(sql.slice(index, stop));
      index = stop;
      continue;
    }
    if (char === "'") {
      // A literal: skip it whole, including the `''` escape.
      let cursor = index + 1;
      while (cursor < length) {
        if (sql[cursor] === "'" && sql[cursor + 1] === "'") cursor += 2;
        else if (sql[cursor] === "'") break;
        else cursor += 1;
      }
      out += "''";
      index = Math.min(cursor + 1, length);
      continue;
    }
    if (char === '"') {
      // An identifier is not a literal: keep it, it is what the rules match on.
      const end = sql.indexOf('"', index + 1);
      const stop = end === -1 ? length : end;
      out += sql.slice(index, stop + 1);
      index = stop + 1;
      continue;
    }
    if (char === "$") {
      const match = /^\$[A-Za-z_]*\$/u.exec(sql.slice(index));
      if (match) {
        const tag = match[0];
        // Keep executable PL/pgSQL; ordinary quoted literals and comments are
        // still removed by the scanner on subsequent iterations.
        out += tag;
        index += tag.length;
        continue;
      }
    }
    out += char;
    index += 1;
  }
  return out;
}

/** Splits on `;` that is not inside a dollar-quoted body. */
export function splitStatements(sql) {
  const code = stripSqlComments(sql);
  const statements = [];
  let depth = 0;
  let start = 0;
  let index = 0;
  while (index < code.length) {
    const char = code[index];
    if (char === "$") {
      const match = /^\$[A-Za-z_]*\$/u.exec(code.slice(index));
      if (match) {
        const tag = match[0];
        const end = code.indexOf(tag, index + tag.length);
        index = end === -1 ? code.length : end + tag.length;
        continue;
      }
    }
    if (char === "(") depth += 1;
    else if (char === ")") depth = Math.max(0, depth - 1);
    else if (char === ";" && depth === 0) {
      statements.push(code.slice(start, index).trim());
      start = index + 1;
    }
    index += 1;
  }
  const tail = code.slice(start).trim();
  if (tail) statements.push(tail);
  return statements.filter((statement) => statement.replace(/[^A-Za-z]/gu, "") !== "<body>");
}

const identifier = String.raw`"([^"]+)"`;
const tableOf = (statement, keyword) =>
  new RegExp(String.raw`${keyword}\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?${identifier}`, "iu").exec(statement)?.[1] ?? null;

/**
 * The phase of one statement, plus the table/column it acts on. `contract` is
 * the only phase that needs an approval today; the others exist so the ordering
 * rules can ask "was this table written before it was made mandatory?".
 */
function withKinds(result) {
  return result.kinds === undefined ? { ...result, kinds: [result.phase] } : result;
}

export function classifyStatement(statement) {
  return withKinds(classifyStatementInner(statement));
}

function classifyStatementInner(statement) {
  const sql = statement.replace(/\s+/gu, " ").trim();
  if (/^CREATE\s+TABLE/iu.test(sql)) return { phase: "expand", table: tableOf(sql, "CREATE\\s+TABLE"), columns: [] };
  if (/^CREATE\s+(?:UNIQUE\s+)?INDEX/iu.test(sql)) return { phase: "expand", table: tableOf(sql, "ON"), columns: [] };
  if (/^CREATE\s+SCHEMA\b/iu.test(sql)) return { phase: "expand", table: null, columns: [] };
  if (/^CREATE\s+TYPE/iu.test(sql)) return { phase: "expand", table: null, columns: [] };
  if (/^ALTER\s+TYPE\b[\s\S]*\bRENAME\b/iu.test(sql)) return { phase: "contract", table: tableOf(sql, "ALTER\\s+TYPE"), columns: [] };
  if (/^ALTER\s+TYPE\b/iu.test(sql)) return { phase: "expand", table: null, columns: [] };
  if (/^(BEGIN|COMMIT|ROLLBACK)\b/iu.test(sql)) return { phase: "neutral", kinds: [], table: null, columns: [] };
  if (/^LOCK\s+TABLE\b/iu.test(sql)) return { phase: "neutral", kinds: [], table: tableOf(sql, "LOCK\\s+TABLE"), columns: [] };
  if (/^DROP\s+TRIGGER\b/iu.test(sql)) return { phase: "contract", table: tableOf(sql, "ON"), columns: [] };
  if (/^CREATE\s+CONSTRAINT\s+TRIGGER\b/iu.test(sql)) return { phase: "expand", table: tableOf(sql, "ON"), columns: [] };
  if (/^WITH\b/iu.test(sql)) {
    if (/\bUPDATE\b/iu.test(sql) || /\bINSERT\s+INTO\b/iu.test(sql)) return { phase: "backfill", table: null, columns: [] };
    if (/\bDELETE\s+FROM\b/iu.test(sql)) return { phase: "contract", table: null, columns: [], statement: sql };
  }
  if (/^SELECT\s+setval\s*\(/iu.test(sql)) return { phase: "backfill", table: null, columns: [] };
  if (/^DROP\s+TABLE/iu.test(sql)) return { phase: "contract", table: tableOf(sql, "DROP\\s+TABLE"), columns: [] };
  if (/^DROP\s+(?:INDEX|TYPE|CONSTRAINT)/iu.test(sql)) return { phase: "contract", table: tableOf(sql, "ON"), columns: [] };
  if (/^TRUNCATE/iu.test(sql)) {
    return { phase: "contract", table: tableOf(sql, "TRUNCATE\\s+(?:TABLE\\s+)?"), columns: [], statement: sql };
  }
  if (/^(INSERT|UPDATE)/iu.test(sql)) {
    const table = /^\s*INSERT\s+INTO\s+"([^"]+)"/iu.exec(sql)?.[1] ?? tableOf(sql, "UPDATE");
    return { phase: "backfill", table, columns: [] };
  }
  if (/^DELETE\s+FROM/iu.test(sql)) {
    const scoped = /\bWHERE\b/iu.test(sql);
    return { phase: scoped ? "backfill" : "contract", table: tableOf(sql, "DELETE\\s+FROM"), columns: [], unscopedDelete: !scoped };
  }
  if (/^ALTER\s+TABLE/iu.test(sql)) {
    const table = tableOf(sql, "ALTER\\s+TABLE");
    const body = sql.replace(/^ALTER\s+TABLE\s+"[^"]+"\s*/iu, "");
    const clauses = body.split(/,(?![^()]*\))/u).map((clause) => clause.trim());
    const columns = [];
    let phase = null;
    const unscoped = [];
    for (const clause of clauses) {
      if (/^ADD\s+COLUMN/iu.test(clause) || /^ADD\s+CONSTRAINT/iu.test(clause)) {
        phase = phase ?? "expand";
        const column = new RegExp(String.raw`ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?${identifier}`, "iu").exec(clause)?.[1];
        const notNull = /\bNOT\s+NULL\b/iu.test(clause);
        const hasDefault = /\bDEFAULT\b/iu.test(clause);
        if (column) columns.push({ name: column, notNull, hasDefault });
        if (notNull && !hasDefault && column) {
          unscoped.push({ code: lifecycleCodes.addNotNullWithoutDefault, column });
        }
        continue;
      }
      if (/^ALTER\s+COLUMN/iu.test(clause) && /\bSET\s+NOT\s+NULL\b/iu.test(clause)) {
        phase = "contract";
        const column = new RegExp(String.raw`ALTER\s+COLUMN\s+${identifier}`, "iu").exec(clause)?.[1];
        if (column) columns.push({ name: column, setNotNull: true });
        continue;
      }
      if (/\b(?:DROP|RENAME)\b/iu.test(clause)) {
        phase = "contract";
        const column = new RegExp(String.raw`ALTER\s+COLUMN\s+${identifier}`, "iu").exec(clause)?.[1];
        if (column) columns.push({ name: column, dropped: true });
        continue;
      }
      if (/^(CREATE|ADD)\s+(?:UNIQUE\s+)?(?:INDEX|CONSTRAINT)/iu.test(clause)) {
        phase = phase ?? "expand";
        continue;
      }
      phase = phase ?? "expand";
    }
    /*
      One `ALTER TABLE` can carry both phases at once (`ADD COLUMN …, DROP COLUMN …`).
      `phase` stays the *highest* one — that is what an approval is needed for — and
      `kinds` keeps every clause, so the summary does not under-report an expand just
      because a contract shared its statement.
    */
    const kinds = [];
    if (clauses.some((clause) => /^(ADD\s+COLUMN|ADD\s+CONSTRAINT)/iu.test(clause))) kinds.push("expand");
    if (clauses.some((clause) => /^ALTER\s+COLUMN[^]*\bSET\s+NOT\s+NULL\b|\b(?:DROP|RENAME)\b/iu.test(clause))) {
      kinds.push("contract");
    }
    return { phase: phase ?? "expand", kinds: kinds.length > 0 ? kinds : ["expand"], table, columns, unscoped, statement: sql };
  }
  if (/^DO\b/iu.test(sql)) {
    // PL/pgSQL bodies are executable code, not comments. Be conservative for
    // direct destructive DDL; string literals have already been blanked.
    if (
      /\bEXECUTE\b/iu.test(sql) ||
      /\b(?:DROP|TRUNCATE)\s+(?:TABLE|INDEX|TYPE|SCHEMA|SEQUENCE|TRIGGER|CONSTRAINT)\b|\bALTER\s+TABLE\b[^;]*\b(?:DROP|RENAME|SET\s+NOT\s+NULL)\b|\bALTER\s+TYPE\b[^;]*\bRENAME\b|\bDELETE\s+FROM\b[^;]*(?:;|$)/iu.test(sql)
    ) {
      return { phase: "contract", table: null, columns: [], statement: sql };
    }
    return { phase: "expand", table: null, columns: [] };
  }
  if (/^(CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION|CREATE\s+TRIGGER|CREATE\s+EXTENSION|ALTER\s+SEQUENCE|CREATE\s+SEQUENCE|COMMENT\s+ON|SET\s+|GRANT\s+|REVOKE\s+)/iu.test(sql)) {
    return { phase: "expand", table: tableOf(sql, "ON"), columns: [] };
  }
  // Anything this module does not recognise is reported as-is by the caller; it is
  // never silently called additive.
  return { phase: "unknown", table: null, columns: [], statement: sql.slice(0, 120) };
}

export function analyzeMigration(migration) {
  const statements = splitStatements(migration.sql).map(classifyStatement);
  const phases = new Set(
    statements.flatMap((item) => item.kinds ?? [item.phase]).filter((phase) => phase !== "unknown"),
  );
  const findings = [];
  /*
    Tables that were *written* (backfilled) or *emptied* (unscoped DELETE / TRUNCATE)
    so far. An emptied table satisfies `SET NOT NULL` for the same reason a backfill
    does: there is no row left that could violate it. Only writes that come *before*
    the constraint count — a backfill after it is a deploy that already failed.
  */
  const writtenSoFar = new Set();

  for (const statement of statements) {
    const wrote = statement.phase === "backfill" || statement.unscopedDelete === true || /^TRUNCATE/iu.test(statement.statement ?? "");
    if (wrote && statement.table) writtenSoFar.add(statement.table);
    for (const item of statement.unscoped ?? []) {
      findings.push({
        code: item.code,
        migration: migration.name,
        detail: `ADD COLUMN "${item.column}" NOT NULL bez DEFAULT na "${statement.table}"`,
      });
    }
    if (statement.phase === "contract" && statement.unscopedDelete) {
      findings.push({
        code: lifecycleCodes.unscopedDelete,
        migration: migration.name,
        detail: `DELETE FROM "${statement.table}" bez WHERE briše sve redove`,
      });
    }
    for (const column of statement.columns ?? []) {
      if (!column.setNotNull) continue;
      const backfilled = writtenSoFar.has(statement.table);
      const addedWithDefaultInThisFile = statements
        .filter((item) => item.table === statement.table)
        .flatMap((item) => item.columns ?? [])
        .some((item) => item.name === column.name && item.notNull && item.hasDefault);
      if (!backfilled && !addedWithDefaultInThisFile) {
        findings.push({
          code: lifecycleCodes.setNotNullWithoutBackfill,
          migration: migration.name,
          detail: `SET NOT NULL "${column.name}" na "${statement.table}" bez prethodnog upisa u tu tabelu`,
        });
      }
    }
  }

  return {
    statements,
    phases: [...phases].sort(),
    contracts: statements.filter((item) => (item.kinds ?? [item.phase]).includes("contract")).length,
    backfills: statements.filter((item) => (item.kinds ?? [item.phase]).includes("backfill")).length,
    expands: statements.filter((item) => (item.kinds ?? [item.phase]).includes("expand")).length,
    writesMoreThanOnePhase: phases.has("contract") && (phases.has("expand") || phases.has("backfill")),
    findings,
  };
}

const hash = (sql) => createHash("sha256").update(sql).digest("hex");

/**
 * The gate. `approvals` is `destructive-approvals.json` (unchanged format, so the
 * existing entries keep working); `exceptions` is the mixed-phase roll of honour,
 * one entry per migration that legitimately does more than one phase at once.
 */
export function validateMigrationLifecycle(migrations, manifest = {}, exceptionManifest = {}) {
  const problems = [];
  const approvals = new Map((manifest.approvals ?? []).map((item) => [item.migration, item]));
  const exceptions = new Map((exceptionManifest.exceptions ?? []).map((item) => [item.migration, item]));
  const knownCodes = new Set(Object.values(lifecycleCodes));

  for (const migration of migrations) {
    const analysis = analyzeMigration(migration);
    const digest = hash(migration.sql);
    const hasContract = analysis.contracts > 0;
    if (hasContract) {
      const approval = approvals.get(migration.name);
      if (!approval) problems.push(`${migration.name}: ${lifecycleCodes.contractWithoutApproval}`);
      else if (approval.sha256 !== digest) problems.push(`${migration.name}: ${lifecycleCodes.contractApprovalStale}`);
      else if (!approval.approval?.trim()) problems.push(`${migration.name}: ${lifecycleCodes.contractApprovalEmpty}`);
    }
    if (analysis.writesMoreThanOnePhase) {
      const exception = exceptions.get(migration.name);
      if (!exception) {
        problems.push(
          `${migration.name}: ${lifecycleCodes.mixedPhasesWithoutException} (${analysis.phases.join("+")})`,
        );
      } else if (exception.sha256 !== digest) {
        problems.push(`${migration.name}: ${lifecycleCodes.exceptionStale}`);
      }
    }
    for (const statement of analysis.statements) {
      if (statement.phase === "unknown") {
        problems.push(`${migration.name}: ${lifecycleCodes.unknownStatement} — ${statement.statement}`);
      }
    }
    for (const finding of analysis.findings) {
      if (finding.code === lifecycleCodes.setNotNullWithoutBackfill) {
        const exception = exceptions.get(migration.name);
        if (!exception || exception.sha256 !== hash(migration.sql)) {
          problems.push(`${migration.name}: ${finding.code} — ${finding.detail}`);
        }
        continue;
      }
      // The rest are contract-level and are covered by the approval above, which is
      // what makes them a deliberate operator decision instead of a habit.
      const approval = approvals.get(migration.name);
      if (!approval) problems.push(`${migration.name}: ${finding.code} — ${finding.detail}`);
    }
  }

  for (const name of approvals.keys()) {
    if (!migrations.some((item) => item.name === name)) problems.push(`${name}: ${lifecycleCodes.approvalWithoutMigration}`);
  }
  for (const [name, exception] of exceptions) {
    if (!migrations.some((item) => item.name === name)) problems.push(`${name}: ${lifecycleCodes.exceptionWithoutMigration}`);
    const codes = Array.isArray(exception.codes) ? exception.codes : [exception.code];
    for (const code of codes.filter(Boolean)) {
      if (!knownCodes.has(code)) problems.push(`${name}: ${lifecycleCodes.exceptionUnknownCode}:${code}`);
    }
    if (!exception.approval?.trim()) problems.push(`${name}: ${lifecycleCodes.exceptionUnknownCode}:approval`);
  }
  return problems;
}

/** The report an operator reads: one line per migration, phases and counts. */
export function summarize(migrations) {
  return migrations.map((migration) => {
    const analysis = analyzeMigration(migration);
    return {
      name: migration.name,
      phases: analysis.phases,
      expand: analysis.expands,
      backfill: analysis.backfills,
      contract: analysis.contracts,
      mixed: analysis.writesMoreThanOnePhase,
      findings: analysis.findings,
    };
  });
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const migrationRoot = path.join(root, "backend/prisma/migrations");
  const names = (await readdir(migrationRoot, { withFileTypes: true }))
    .filter((item) => item.isDirectory())
    .map((item) => item.name);
  const migrations = await Promise.all(
    names.map(async (name) => ({ name, sql: await readFile(path.join(migrationRoot, name, "migration.sql"), "utf8") })),
  );
  const manifest = JSON.parse(await readFile(path.join(root, "ops/migrations/destructive-approvals.json"), "utf8"));
  const exceptions = JSON.parse(await readFile(path.join(root, "ops/migrations/lifecycle-exceptions.json"), "utf8"));
  const problems = validateMigrationLifecycle(migrations, manifest, exceptions);
  const report = summarize(migrations);
  const mixed = report.filter((item) => item.mixed).length;
  const contracts = report.reduce((total, item) => total + item.contract, 0);
  const backfills = report.reduce((total, item) => total + item.backfill, 0);
  const expands = report.reduce((total, item) => total + item.expand, 0);
  if (process.argv.includes("--report")) {
    for (const item of report) {
      const flags = [item.mixed ? "mixed" : "single", ...item.findings.map((finding) => finding.code)].join(",");
      console.log(`${item.name.padEnd(52)} ${item.phases.join("+").padEnd(20)} ${flags}`);
    }
  }
  if (problems.length) throw new Error(problems.join("\n"));
  console.log(
    `✓ migration lifecycle: ${migrations.length} migracija, ${expands} expand / ${backfills} backfill / ${contracts} contract, ` +
      `${mixed} miješanih faza (sve sa izuzetkom), bez set-not-null-bez-backfill nalaza`,
  );
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
