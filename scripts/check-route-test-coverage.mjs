#!/usr/bin/env node
/**
 * W2.37d gate: a mutating route without a test that asserts **success** is a hole.
 *
 * **Zašto postoji.** `DELETE /groups/:id` je vraćalo 500 za svaku grupu, a E2E je
 * tu rutu zvao samo kao cleanup (`.catch(() => undefined)`) i kao provjeru
 * **403** — a 403 nastaje prije transakcije, pa se tijelo rute nikad nije
 * izvršilo. `PATCH /organizational-units/:id` nije zvao **nijedan** E2E spec.
 * Oba sloja su bila zelena jer su mjerila „ruta postoji", ne „ruta radi".
 *
 * Mjeri se ono što je provjerljivo statički: za svaku mutirajuću rutu iz
 * `docs/backend/backend-wiring-manifest.json` traži se pojava u
 * `e2e/tests/*.spec.ts` ili `backend/src/**\/*.integration.spec.ts`, i to pojava
 * koja **tvrdi uspjeh** — `requestJson` (baca na non-2xx), `toBe(200|201|204)`
 * ili `.ok` provjera. Poziv koji je odmah u `.catch(...)` (cleanup) ili koji
 * tvrdi 4xx **ne** računa se.
 *
 * Dug iz prošlosti je u `scripts/route-test-coverage.baseline.json`: guard pada
 * ako se pojavi **nova** rupa, ako broj rupa poraste, ili ako neka od
 * `criticalRoutes` nije pokrivena. `--write` regeneriše baseline (samo smije da
 * se smanjuje — to piše i u zaglavlju fajla).
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = "docs/backend/backend-wiring-manifest.json";
const baselinePath = "scripts/route-test-coverage.baseline.json";
const mutatingMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Rute na kojima je „nema testa" već jednom proizvelo produkcijski defekt.
 * Ne smiju se pokrivati baseline-om: moraju imati test koji tvrdi uspjeh.
 */
export const criticalRoutes = Object.freeze([
  "POST /groups",
  "DELETE /groups/:groupId",
  "POST /organizational-units",
  "PATCH /organizational-units/:organizationalUnitId",
  "DELETE /organizational-units/:organizationalUnitId",
  "POST /directory-sync/manual-catalog/organizational-units/from-tree",
]);

const successWindow =
  /requestJson|\.status\s*\)?\s*\.toBe\(\s*(?:200|201|204)\b|toBe\(\s*(?:200|201|204)\b/u;
/*
 * Suprotni signali: cleanup (`.catch(...)`) i namjerno negativan test
 * (`rejects`, `toBe(4xx)`). Bez ovoga bi `requestJson` iz prethodnog asserta
 * „pokrio" rutu koju spec zapravo odbija.
 */
const cleanupWindow = /\.catch\(/u;
const negativeWindow = /\.rejects|toBe\(\s*4\d\d/u;

/** `/groups/:groupId` → RegExp that matches `/groups/${group.id}` and `/groups/abc`. */
/*
 * Segment sa parametrom (`:groupId`) u testovima izgleda kao `${group.id}` ili
 * kao doslovna vrijednost. Podržano je oboje; `u` flag traži da svi escape-i
 * budu sintaksni, pa se obrazac drži kao običan string (ne `String.raw`).
 */
const paramSegment = "(?:\\$\\{[^}]+\\}|[^/'\"\\s]+)";

export function routePattern(routePath) {
  const segments = routePath.replace(/^\/|\/$/gu, "").split("/");
  const pattern = segments
    .map((segment) =>
      segment.startsWith(":")
        ? paramSegment
        : segment.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"),
    )
    .join("/");
  return new RegExp(`/${pattern}`, "gu");
}

export function routeKey(method, routePath) {
  return `${method} ${routePath}`;
}

function listSpecSources(root, options = {}) {
  const sources = [];
  const e2eDirectory = path.join(root, "e2e", "tests");
  if (existsSync(e2eDirectory)) {
    for (const entry of readdirSync(e2eDirectory)) {
      if (entry.endsWith(".spec.ts")) {
        sources.push({
          file: path.join("e2e", "tests", entry),
          source: readFileSync(path.join(e2eDirectory, entry), "utf8"),
        });
      }
    }
  }
  const backendDirectory = path.join(root, "backend", "src");
  if (existsSync(backendDirectory)) {
    const walk = (directory) => {
      for (const entry of readdirSync(directory)) {
        const full = path.join(directory, entry);
        if (statSync(full).isDirectory()) {
          walk(full);
        } else if (entry.endsWith(".integration.spec.ts")) {
          sources.push({
            file: path.relative(root, full).replace(/\\/gu, "/"),
            source: readFileSync(full, "utf8"),
          });
        }
      }
    };
    walk(backendDirectory);
  }
  return options.sources ?? sources;
}

/**
 * True when at least one occurrence of the route asserts a successful call.
 *
 * - `requestJson` je dokaz uspjeha: helper baca na non-2xx.
 * - `request(...)` je dokaz tek uz `200`/`201`/`204` u istoj ili narednoj provjeri.
 * - `.catch(...)` odmah iza poziva je cleanup i ne računa se.
 * - `rejects`/`4xx` **neposredno iza** poziva označava namjerno negativan test, pa
 *   se pojava preskače (4xx iz neke druge provjere u istom testu ne poništava
 *   uspješan poziv — zato se negativni signal gleda samo iza poziva).
 */
export function hasSuccessfulCall(sources, routePath) {
  for (const { source } of sources) {
    const pattern = routePattern(routePath);
    for (const match of source.matchAll(pattern)) {
      const before = source.slice(Math.max(0, match.index - 400), match.index);
      const after = source.slice(match.index, match.index + 260);
      if (cleanupWindow.test(after.slice(0, 120))) {
        continue;
      }
      if (negativeWindow.test(after.slice(0, 160))) {
        continue;
      }
      if (successWindow.test(before) || successWindow.test(after)) {
        return true;
      }
    }
  }
  return false;
}

export function collectCoverage(root, options = {}) {
  const manifest = JSON.parse(readFileSync(path.join(root, manifestPath), "utf8"));
  const sources = listSpecSources(root, options);
  const routes = manifest.routes
    .filter((route) => mutatingMethods.has(route.method))
    .map((route) => routeKey(route.method, route.path))
    .sort();
  const uncovered = routes.filter((key) => !hasSuccessfulCall(sources, key.split(" ")[1]));
  return { routes, uncovered };
}

function readBaseline(root) {
  const file = path.join(root, baselinePath);
  if (!existsSync(file)) {
    return { maxUncovered: Number.POSITIVE_INFINITY, uncovered: [] };
  }
  return JSON.parse(readFileSync(file, "utf8"));
}

function writeBaseline(root, uncovered) {
  const payload = {
    note:
      "W2.37d — mutirajuće rute bez testa koji tvrdi uspjeh. Baseline smije samo da se smanjuje; " +
      "novu rutu bez testa guard odbija. Regenerisati sa `node scripts/check-route-test-coverage.mjs --write`.",
    maxUncovered: uncovered.length,
    uncovered,
  };
  const file = path.join(root, baselinePath);
  writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`);
}

export function evaluate({ root = repoRoot, baseline = readBaseline(root), uncovered }) {
  const violations = [];
  for (const key of criticalRoutes) {
    if (uncovered.includes(key)) {
      violations.push(
        `kritična ruta bez testa koji tvrdi uspjeh: ${key} — dodaj E2E ili integracijski test`,
      );
    }
  }
  const known = new Set(baseline.uncovered);
  for (const key of uncovered) {
    if (!known.has(key) && !criticalRoutes.includes(key)) {
      violations.push(`nova ruta bez testa koji tvrdi uspjeh: ${key}`);
    }
  }
  if (uncovered.length > baseline.maxUncovered) {
    violations.push(
      `broj nepokrivenih mutirajućih ruta je porastao: ${uncovered.length} > ${baseline.maxUncovered}`,
    );
  }
  return violations;
}


function main() {
  const write = process.argv.includes("--write");
  const { routes, uncovered } = collectCoverage(repoRoot);
  if (write) {
    writeBaseline(repoRoot, uncovered);
    console.log(
      `check-route-test-coverage: baseline zapisan — ${uncovered.length}/${routes.length} ` +
        "mutirajućih ruta nema test koji tvrdi uspjeh",
    );
    return;
  }
  const violations = evaluate({ uncovered });
  if (violations.length > 0) {
    console.error("check-route-test-coverage: FAIL");
    for (const violation of violations) {
      console.error(`  - ${violation}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(
    `check-route-test-coverage: OK (${routes.length - uncovered.length}/${routes.length} ` +
      `mutirajućih ruta ima test koji tvrdi uspjeh; ${uncovered.length} u baseline-u)`,
  );
  // Vidljiv dug po modulu — baseline smije samo da se smanjuje, pa se ovo
  // poređenje vidi u svakom CI logu.
  const byPrefix = new Map();
  for (const key of uncovered) {
    const [, routePath] = key.split(" ");
    const prefix = `/${routePath.split("/")[1] ?? ""}`;
    byPrefix.set(prefix, (byPrefix.get(prefix) ?? 0) + 1);
  }
  const summary = [...byPrefix.entries()]
    .sort((left, right) => right[1] - left[1])
    .map(([prefix, count]) => `${prefix} ${count}`)
    .join(", ");
  console.log(`  rupe po modulu: ${summary}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
