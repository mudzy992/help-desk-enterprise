import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repositoryRoot = path.resolve(backendRoot, "..");

const read = (...segments) => readFileSync(path.join(repositoryRoot, ...segments), "utf8");

test("redis reconnect contract je vezan u CI — inace bi bio dokaz koji se nikad ne izvrsava", () => {
  /*
    W1.10 (`BA-xcut-12`) je pokazao kako dokaz moze postojati a ne izvrsavati se: novi
    integration spec nije bio na listi izolovanog runnera, a PG+Redis je bio zelen.
    Isti rizik vazi za svaku contract skriptu: ako je niko ne pozove, njeno postojanje
    nista ne dokazuje. Zato ovaj test pita workflow, ne vjeruje namjeri.
  */
  const workflow = read(".github", "workflows", "ci.yml");
  assert.match(workflow, /npm run redis:reconnect-contract/u);
  const packageJson = JSON.parse(read("backend", "package.json"));
  assert.equal(
    packageJson.scripts["redis:reconnect-contract"],
    "node scripts/redis-reconnect-contract.mjs",
  );
  // Postoji fajl na koji skripta pokazuje.
  assert.ok(read("backend", "scripts", "redis-reconnect-contract.mjs").length > 0);
});

test("contract skripta mjeri ponasanje, a ne prepisuje brojeve iz koda", () => {
  /*
    Nalaz `BA-xcut-15` je bio o ponasanju koje niko nije izmjerio. Skripta zato mora
    stvarno zvati ioredis (zdrav i mrtav port), a ne porediti konstante medju sobom.
  */
  const source = read("backend", "scripts", "redis-reconnect-contract.mjs");
  assert.match(source, /new Redis\(/u, "mora praviti stvaran ioredis klijent");
  assert.match(source, /deadPort|createServer/u, "mora imati port na kojem nista ne slusa");
  assert.match(source, /Date\.now\(\)/u, "mora mjeriti vrijeme, ne pretpostavljati ga");
  // The measured ceiling has to come from the policy module, not a literal in the script.
  assert.match(source, /redisCommandTimeoutMs/u);
  assert.match(source, /redisBreakerOpenMs/u);
  assert.match(source, /stvarni oporavak/u, "mora provjeriti oporavak istog klijenta nakon prekida veze");
  assert.match(source, /setAvailable\(false\)[\s\S]*setAvailable\(true\)/u, "mora vratiti Redis put nakon simuliranog ispada");
});

test("politika je uvezena iz builda, pa skripta ne moze odstupiti od proizvoda", () => {
  /*
    Skripta uvozi `dist/src/common/redis/redis-client-contract.js`. To je namjerno:
    da mjeri politiku koju proizvod stvarno ima. Zato CI mora build prije nje — ako
    korak prijede build, skripta pukne na uvozu, a ne tiho preskoci provjeru.
  */
  const workflow = read(".github", "workflows", "ci.yml");
  const buildIndex = workflow.indexOf("npm run build && DB_MAX_CONNECTIONS");
  const contractIndex = workflow.indexOf("npm run redis:reconnect-contract");
  assert.ok(buildIndex >= 0, "build korak mora postojati u istom jobu");
  assert.ok(
    contractIndex > buildIndex,
    "contract korak mora doci POSLI builda — uvoz iz dist/ inace pada",
  );
  const source = read("backend", "scripts", "redis-reconnect-contract.mjs");
  assert.match(source, /\.\.\/dist\/src\/common\/redis\/redis-client-contract\.js/u);
});

test("jedinicni ugovor pokriva sve tri tvrdnje nalaza", () => {
  /*
    Nalaz trazi tri stvari: reconnect, offline-queue (ograniceno cekanje) i circuit
    breaker. Svaka mora imati svoj test u specu, inace se jedna tiho izgubi.
  */
  const spec = read("backend", "src", "common", "redis", "redis-client-contract.spec.ts");
  for (const claim of ["reconnect", "commandTimeout", "circuit breaker"]) {
    assert.ok(
      spec.toLowerCase().includes(claim.toLowerCase()),
      `spec mora pokrivati: ${claim}`,
    );
  }
  // The measured number from the finding must appear, so the next reader sees why the
  // ceiling exists instead of finding a magic constant.
  assert.match(spec, /10[.,]?5|10538|10_538/u);
});
