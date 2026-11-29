#!/usr/bin/env node
/**
 * W2.37d gate: a spec may not silence the audit policy.
 *
 * **Zašto postoji.** W2.12 je u `group.deleted` audit dodao `dependencies`, a
 * registar akcija je dozvoljavao samo `before`. Niko to nije vidio jer je svaki
 * write-path spec mock-ao tačno onaj sloj koji odbija zapis:
 *
 * ```ts
 * jest.mock('./record-group-change', () => ({ recordGroupChange: jest.fn() }));
 * ```
 *
 * Test je tada tvrdio „pozvao sam pisca", a ne „ono što sam poslao je zakonito".
 * U produkciji je `prepareAuditEntry` odbio zapis **unutar** transakcije, pa se
 * nijedna grupa nije mogla obrisati (`AUDIT_METADATA_FIELD_NOT_ALLOWED:…`).
 *
 * Pravilo: mock pisca mora ići kroz `createAuditWriterDouble(...)`
 * (`backend/src/test-support/audit-writer-double.ts`), koji poziva **stvarni**
 * modul pisca nad lažnim transakcionim klijentom — dakle registar akcija,
 * allowlista metadata, scope pravilo i hash lanca se izvršavaju u testu.
 *
 * Drugo pravilo: `mockReset()`, `mockResolvedValue()` i `mockImplementation()` na
 * tim mockovima brišu validirajuću implementaciju. Dozvoljeno je `mockClear()`,
 * a `mockImplementation` samo ako u istom pozivu zove `getAuditWriterDouble(...)`.
 *
 * `--write` nije podržan: svaki nalaz je izmjena koda.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const scannedRoots = ["backend/src"];

/** Writers whose mock replaces the audit policy. */
export const auditWriterPattern =
  /(?:^|\/)(record-[a-z0-9-]+-change|append-audit-log|record-audit-entry)$/u;

/** Named symbols those modules export (used to spot overrides that strip validation). */
const writerSymbolPattern =
  /\b(?:recordGroupChange|recordUserChange|recordOrganizationalUnitChange|recordManualDirectoryCatalogChange|recordTicketSlaRuntimeEvent|appendAuditLog|recordAuditEntry)\b/u;

const strippingMockPattern = /\.mock(?:Reset|ResolvedValue|ResolvedValueOnce|Implementation)\s*\(/u;

function listSpecFiles(root) {
  const files = [];
  for (const relative of scannedRoots) {
    const absolute = path.join(root, relative);
    if (!existsSync(absolute)) {
      continue;
    }
    const walk = (directory) => {
      for (const entry of readdirSync(directory)) {
        const full = path.join(directory, entry);
        if (statSync(full).isDirectory()) {
          walk(full);
        } else if (entry.endsWith(".spec.ts")) {
          files.push(full);
        }
      }
    };
    walk(absolute);
  }
  return files;
}

/** End index of the `jest.mock(...)` statement that starts at `start`. */
export function statementEnd(text, start) {
  const open = text.indexOf("(", start);
  if (open === -1) {
    return -1;
  }
  let depth = 0;
  let quote = null;
  for (let index = open; index < text.length; index += 1) {
    const character = text[index];
    if (quote !== null) {
      if (character === "\\") {
        index += 1;
        continue;
      }
      if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === "'" || character === '"' || character === "`") {
      quote = character;
    } else if (character === "(") {
      depth += 1;
    } else if (character === ")") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

export function collectViolations(root, options = {}) {
  const files = options.files ?? listSpecFiles(root);
  const violations = [];
  for (const file of files) {
    const relative = path.relative(root, file).replace(/\\/g, "/");
    const source = readFileSync(file, "utf8");
    const mockPattern = /jest\.mock\(\s*(['"])([^'"]+)\1/gu;
    for (const match of source.matchAll(mockPattern)) {
      const modulePath = match[2];
      if (!auditWriterPattern.test(modulePath)) {
        continue;
      }
      const end = statementEnd(source, match.index);
      if (end === -1) {
        violations.push(`${relative}: ne mogu pročitati jest.mock('${modulePath}')`);
        continue;
      }
      const statement = source.slice(match.index, end + 1);
      if (!statement.includes("createAuditWriterDouble(")) {
        violations.push(
          `${relative}: jest.mock('${modulePath}') gasi audit politiku — koristi ` +
            "createAuditWriterDouble(...) iz backend/src/test-support/audit-writer-double.ts",
        );
      }
    }
    // `mockReset`/`mockResolvedValue`/`mockImplementation` would replace the
    // validating implementation with a plain no-op.
    const overridePattern = new RegExp(
      `${writerSymbolPattern.source}[^;\\n]{0,80}${strippingMockPattern.source}`,
      "gu",
    );
    for (const match of source.matchAll(overridePattern)) {
      const window = source.slice(match.index, match.index + 400);
      if (window.includes("getAuditWriterDouble(")) {
        continue;
      }
      const line = source.slice(0, match.index).split("\n").length;
      violations.push(
        `${relative}:${line}: mock na audit piscu briše validaciju — koristi ` +
          "mockClear() ili getAuditWriterDouble(...).run unutar mockImplementation",
      );
    }
  }
  return violations;
}

function main() {
  const violations = collectViolations(repoRoot);
  if (violations.length > 0) {
    console.error("check-audit-policy-mocks: FAIL");
    for (const violation of violations) {
      console.error(`  - ${violation}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(
    "check-audit-policy-mocks: OK (svaki mock audit pisca ide kroz stvarnu politiku)",
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
