# W1.15 — `BA-xcut-21`: metric cardinality i W3C trace propagation

**Datum:** 2026-10-29
**Val:** 1, Faza 4 — ostatak Vala 1
**Nalaz:** `BA-xcut-21` (P2) — „Metric cardinality i distributed trace propagation nisu dokazani”
**Status paketa:** implementacija i lokalni dokaz su spremni; formalno zatvaranje čeka standardni PR/CI gate.

## 1. Nalaz i acceptance

Audit nije imao centralni ugovor za dopuštene metric dimenzije, TTL-ove ni kardinalnost Redis keyspace-a. HTTP request logovi su koristili putanju zahtjeva, a ne nužno registrovani route template; event-loop i WebSocket heartbeat ključevi uključivali su process UUID. API request trace context nije se prenosio kroz `AsyncLocalStorage`, a enqueue/worker granica BullMQ-a nije imala testiran W3C metadata tok.

Acceptance je: konačne i centralno definisane dimenzije; budžet koji se računa iz stvarnog route manifesta i zajedničkog TTL ugovora; negativni testovi koji dokazuju da guard odbija prekoračenje; W3C kontekst koji se prenosi API → BullMQ → worker bez kopiranja request/job payloada; real-Redis integracioni test registrovan u CI. Nema DB sheme ni migracije.

## 2. Implementacija

### Centralni metric ugovor i route labels

`backend/src/common/observability/metric-cardinality.contract.ts` je jedini izvor za konačne vrijednosti HTTP method/status, login-security evente, asset-operation evente i WebSocket room/failure vrste, kao i retention TTL-ove. `estimateRedisMetricKeyCardinality()` obračunava broj istovremeno zadržanih minute-bucket ključeva, uključujući djelimičnu tekuću minutu.

`http-route-label.ts` čita samo framework `request.route.path` template, nikad `originalUrl`, `url` ili mount `baseUrl`. Nevalidna/nepoznata putanja dobija rezervisani `__unmatched__`; runtime normalizer ima tvrdu granicu broja route template-a. HTTP method/status vrijednosti se normalizuju na konačne skupove. Request log/DB-query metrička putanja i HTTP metrics middleware sada koriste isti normalizer.

### Redis metric keyspace

- Login-security i asset-operation brojači koriste centralne event dimenzije i TTL; memory fallback login-security store periodično briše istekle minute-bucket entryje tako da i režim bez Redis injekcije ne raste neograničeno.
- WebSocket emit/failure labeli koriste centralne room/failure dimenzije; Redis emit ključevi nemaju instance ID.
- Event-loop gauge je cluster-wide maksimum po minuti, ažuriran atomarno Lua skriptom; reader čita samo četiri minute-bucketa koje TTL od 180 s može zadržati.
- WebSocket liveness koristi jedan zajednički ključ po minuti, i periodični flush ga osvježava i kada nema emitova, pa „tiha minuta” nije nerazlučiva od nedostajućeg collectora. Shutdown flush i dalje čuva pending countere, ali ne piše lažni posljednji heartbeat.

Procjena sadašnjeg keyspace-a je **1.754 / 2.000**: HTTP 142, login-security 968, asset operations 142, WebSocket emits 426, heartbeat 71, event-loop 4 i change downtime drift 1.

### W3C context i BullMQ

`trace-context.ts` validira ograničene `traceparent`/`tracestate` zaglavlja, otvara lokalni non-recording context i izvršava nastavak HTTP zahtjeva kroz zajednički `AsyncLocalStorageContextManager`. `main.ts` registruje Express-style middleware na ulazu, prije body parsera i Nest/Express dispatcha, tako da se i greške parsera i downstream handleri izvršavaju u kontekstu zahtjeva. Unit test direktno provjerava da downstream `next()` vidi validirani trace ID.

`bullmq-trace-telemetry.ts` implementira BullMQ telemetry hook. Job metadata nosi samo W3C `traceparent` i opcionalni `tracestate` (najviše 1 KiB ukupno); ne kopira se HTTP header mapa, request body ni job payload. Na worker strani se neispravan, prevelik ili nepoznat metadata ignorira. Ovo je **context propagation**, ne exporter/collector: span ID-jevi su non-recording i paket ne tvrdi da spanovi ili metrici šalju podatke eksternom observability backendu.

### CI cardinality gate

`backend/scripts/check-metric-cardinality.mjs` učitava isti TypeScript ugovor koji koristi runtime. `metrics:cardinality:check` provjerava generated wiring manifest, canonical/ograničene route putanje, literal identifier putanje, konačne metode, HTTP series ceiling, Redis TTL/key ceiling i centralno wiring korištenje. `metrics:cardinality:test` pokriva budžet na granici i negativne slučajeve (route count drift, literal ID, query string i nebudžetirana metoda). Oba checka su dodana u `.github/workflows/ci.yml`.

Real-Redis spec `trace-context-propagation.integration.spec.ts` dodan je u `run-isolated-integration.mjs` i njegov harness guard; u CI-u koristi queue/worker pod jedinstvenim prefixom i stvarno Redis enqueue/process ciklus.

## 3. Dokaz

### Lokalni testovi i provjere

- `npm run build` (`nest build`): **prošao**; generated Prisma klijent je već bio kompletan.
- `npx tsc --noEmit --pretty false -p tsconfig.build.json`: **prošao**.
- Ciljane Jest suiteove (observability, Redis config, request metrics, asset metrics, security i ops-health): **15 suiteova / 117 testova prošlo**; **2 suitea / 2 testa skipped** jer sandbox nema `REDIS_HOST` — W1.15 real-Redis propagation i postojeći asset-metrics acceptance test.
- `npm run metrics:cardinality:check`: **prošao** — 513 jedinstvenih ruta + fallback = 514/768; HTTP series 36.864/40.000; Redis metric keys 1.754/2.000.
- `npm run metrics:cardinality:test`: **3/3** prošla, uključujući over-budget i neispravne-manifest negative caseove.
- `npm run test:integration-harness`: **30/30** prošla; real-Redis propagation spec je registrovan za CI.
- `npm run wiring:check`: **99 controllera / 641 ruta / 3 globalna HTTP providera**, prošao.
- `npm run wiring:test`: **13/13** prošla.
- ESLint nad izmijenjenim TypeScript i `.mjs` fajlovima sa `--max-warnings=0`: **0 errora / 0 warninga**.
- `npm run audit:traceability`: **700/700**, 475 zatvoreno / 225 otvoreno, registar usklađen.
- `NODE_OPTIONS=--max-old-space-size=3072 npm run test:wiring`: **5 suiteova / 13 testova** prošlo (prvo pokretanje bez povećanja Node heap-a doseglo je lokalni sandbox limit; ponovni prolaz je zelen).
- `npm run audit:production`: exit 0 na CI pragu `high`; izvještaj navodi **5 moderate** advisory-ja u postojećem ExcelJS → archiver → glob lancu (ne u novim OpenTelemetry paketima).
- ESLint nad **31 izmijenjenim TypeScript/`.mjs` fajlom** sa `--max-warnings=0`: **0 errora / 0 warninga**. Puni `npm run lint` exit 0, uz **13 postojećih warninga** u nepovezanim fajlovima: `single-policy-guard.spec.ts` (4), `problem-owner-eligibility.spec.ts` (3), `settings-concurrency.spec.ts` (1), `sla-scan-failure-quarantine.spec.ts` (3), `load-ticket-history.spec.ts` (1) i `load-ticket-history.ts` (1). Nijedan nije izmijenjen; zato bi full-repo `--max-warnings=0` i dalje odbio ovaj poznati baseline.

PR CI i real-Redis integracioni run još nisu izvršeni u ovoj fazi. Full E2E je, prema execution planu, odgođen do kraja vala.

### Migracija i rollout

Nema PostgreSQL migracije ni schema promjene. Promijenjeni event-loop i WebSocket heartbeat key format ima prirodni TTL; stari UUID ključevi sami ističu. Tokom miješane verzije rollouta novi ops collector može kratko vratiti `unknown` dok nova API replika ne upiše minute-bucket format. BullMQ worker može obraditi stare poslove bez trace metadata kao novi unsampled root; novi poslovi prenose samo W3C context. Rollback ne zahtijeva data repair.

## 4. Granice i CI closeout

Ovaj paket dokazuje bounded metric label/keyspace i W3C context propagation, ali ne uvodi span exporter, sampling policy, collector endpoint ili external tracing backend. Lokalni sandbox nije imao Redis servis, zato realan enqueue/worker transport dokaz ostaje CI gate. Nalaz ostaje `otvoreno` u audit/traceability registru do zelenog PR gatea.

PR, CI runovi, konačni `audit:traceability` brojevi i merge dokaz dopunjuju se nakon standardnog gatea. Ostali cross-cutting nalazi (uključujući inbound rate limit) ostaju izvan ovog paketa.
