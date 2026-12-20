# W1.15 — `BA-xcut-21`: metric cardinality i W3C trace propagation

**Datum:** 2026-12-15
**Val:** 1, Faza 4 — ostatak Vala 1
**Nalaz:** `BA-xcut-21` (P2) — „Metric cardinality i distributed trace propagation nisu dokazani”
**Status paketa:** `BA-xcut-21` je zatvoren nakon mergea PR [#209](https://github.com/mudzy992/help-desk-enterprise/pull/209) na [`3703c31`](https://github.com/mudzy992/help-desk-enterprise/commit/3703c31ca600a7e2a321f134a7ed2383f641d784) (2026-12-15); finalni PR CI [`49493830184`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49493830184) i stvarna PostgreSQL + Redis integracija prošli su prije mergea.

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

`OpsSignalCollector` zasebno pravi read-only BullMQ `Queue` instance za monitoring, izvan Nest `BullModule` root registracije. Pregled je potvrdio da nisu nasljeđivale root telemetry config; sada `createOpsMonitoredQueueOptions()` prenosi isti queue prefix i `bullMqTraceTelemetry`, a unit test čuva taj ugovor.

### CI cardinality gate

`backend/scripts/check-metric-cardinality.mjs` učitava isti TypeScript ugovor koji koristi runtime. `metrics:cardinality:check` provjerava generated wiring manifest, canonical/ograničene route putanje, literal identifier putanje, konačne metode, HTTP series ceiling, Redis TTL/key ceiling i centralno wiring korištenje. `metrics:cardinality:test` pokriva budžet na granici i negativne slučajeve (route count drift, literal ID, query string i nebudžetirana metoda). Oba checka su dodana u `.github/workflows/ci.yml`.

Real-Redis spec `trace-context-propagation.integration.spec.ts` dodan je u `run-isolated-integration.mjs` i njegov harness guard; u CI-u koristi queue/worker pod jedinstvenim prefixom i stvarno Redis enqueue/process ciklus.

## 3. Dokaz

### Lokalni testovi i provjere

- `npm run build` (`nest build`): **prošao**; generated Prisma klijent je već bio kompletan.
- `npx tsc --noEmit --pretty false -p tsconfig.build.json`: **prošao**.
- Post-review W1.15 Jest selekcija: **16 suite putanja**, **14 suiteova / 64 testa prošla**, a **2 real-Redis suitea / 2 testa skipped** jer sandbox nema `REDIS_HOST` — W1.15 propagation i postojeći asset-metrics acceptance. Ops-health Queue telemetry unit test uključen je u ovu selekciju.
- `npm run metrics:cardinality:check`: **prošao** — 513 jedinstvenih ruta + fallback = 514/768; HTTP series 36.864/40.000; Redis metric keys 1.754/2.000.
- `npm run metrics:cardinality:test`: **3/3** prošla, uključujući over-budget i neispravne-manifest negative caseove.
- `npm run db:migration-timeline:check` je prošao; `npm run db:migration-timeline:test` **11/11**. Follow-up je učinio corpus fixture determinističkim pinovanjem vremena na `baseline.takenAt`.
- `npm run test:integration-harness`: **30/30** prošla; real-Redis propagation spec je registrovan za CI.
- `npm run wiring:check`: **99 controllera / 641 ruta / 3 globalna HTTP providera**, prošao.
- `npm run wiring:test`: **13/13** prošla.
- ESLint nad izmijenjenim TypeScript i `.mjs` fajlovima sa `--max-warnings=0`: **0 errora / 0 warninga**.
- `npm run audit:traceability`: **700/700**, 476 zatvoreno / 224 otvoreno, registar usklađen nakon mergea PR #209.
- `NODE_OPTIONS=--max-old-space-size=3072 npm run test:wiring`: **5 suiteova / 13 testova** prošlo (prvo pokretanje bez povećanja Node heap-a doseglo je lokalni sandbox limit; ponovni prolaz je zelen).
- `npm run audit:production`: exit 0 na CI pragu `high`; izvještaj navodi **5 moderate** advisory-ja u postojećem ExcelJS → archiver → glob lancu (ne u novim OpenTelemetry paketima).
- ESLint nad **31 izmijenjenim TypeScript/`.mjs` fajlom** sa `--max-warnings=0`: **0 errora / 0 warninga**. Puni `npm run lint` exit 0, uz **13 postojećih warninga** u nepovezanim fajlovima: `single-policy-guard.spec.ts` (4), `problem-owner-eligibility.spec.ts` (3), `settings-concurrency.spec.ts` (1), `sla-scan-failure-quarantine.spec.ts` (3), `load-ticket-history.spec.ts` (1) i `load-ticket-history.ts` (1). Nijedan nije izmijenjen; zato bi full-repo `--max-warnings=0` i dalje odbio ovaj poznati baseline.

**CI/PR i merge dokaz:** raniji push CI [`49489202340`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49489202340) je prošao; finalni PR run na headu `34164fe`, [`49493830184`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49493830184), prošao je backend build/test, PostgreSQL + Redis integration, frontend, container/supply-chain, Docs guard, CI gate i mapirane E2E critical flows. PostgreSQL + Redis job [`152366967964`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49493830184/job/152366967964) prošao je za 22m46s, uključujući migration chronology i real integration suites; runner je imao `REDIS_HOST=127.0.0.1` i W1.15 propagation spec je registrovan. Raw per-spec log nije dostupan, pa se zaseban test-count za taj spec ne tvrdi. K6 smoke [`49493830160`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49493830160) je prošao. PR #209 je mergean na [`3703c31`](https://github.com/mudzy992/help-desk-enterprise/commit/3703c31ca600a7e2a321f134a7ed2383f641d784); post-merge master CI [`49497720912`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49497720912) je ukupno prošao, uključujući mapirani critical-flow E2E [`152384470677`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49497720912/job/152384470677). PG+Redis integration u post-merge runu je bio skipped po change-scopeu; real-Redis dokaz je pre-merge job iznad.

Prvi PR run [`49485798180`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49485798180) pao je prije real-Redis suites: W1.9 timeline test očekivao je 100, ali je 15.12. već bilo 99 budućih prefiksa. Follow-up `42cbeec` je vezao test za zabilježeni baseline instant; ponovni PR run je zatim prošao. Full E2E, izvan mapiranog critical-flow dispatcha, ostaje odgođen do kraja vala.

### Migracija i rollout

Nema PostgreSQL migracije ni schema promjene. Promijenjeni event-loop i WebSocket heartbeat key format ima prirodni TTL; stari UUID ključevi sami ističu. Tokom miješane verzije rollouta novi ops collector može kratko vratiti `unknown` dok nova API replika ne upiše minute-bucket format. BullMQ worker može obraditi stare poslove bez trace metadata kao novi unsampled root; novi poslovi prenose samo W3C context. Rollback ne zahtijeva data repair.

## 4. Granice i CI closeout

Ovaj paket dokazuje bounded metric label/keyspace i W3C context propagation, ali ne uvodi span exporter, sampling policy, collector endpoint ili external tracing backend. Lokalni sandbox nije imao Redis servis; realni enqueue/worker put je pokrenut u zelenom pre-merge PostgreSQL + Redis integration jobu [`152366967964`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49493830184/job/152366967964). PR #209 je mergean na [`3703c31`](https://github.com/mudzy992/help-desk-enterprise/commit/3703c31ca600a7e2a321f134a7ed2383f641d784), a post-merge master run [`49497720912`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49497720912) prošao je; njegov PG+Redis job je preskočen po change-scopeu. Full E2E ostaje odgođen do kraja vala. Ostali cross-cutting nalazi (uključujući inbound rate limit) ostaju izvan ovog paketa.

PR/CI, merge SHA i post-merge rezultat sada su zabilježeni iznad. `BA-xcut-21` je zatvoren nakon mergea; ostali nalazi iz audita 44 ostaju prema svojim statusima.

## 5. Nezavisna post-review provjera

Pregledani su centralni metric contract i svi njegovi writeri, route-label normalizer, static cardinality gate, OpenTelemetry context manager, HTTP middleware ordering, BullMQ telemetry adapter, real-Redis integration spec i CI suite registration.

| Acceptance / granica | Nalaz |
|---|---|
| Kardinalnost je konačna i centralna | Label enums, TTL-ovi i key budget nalaze se u `metric-cardinality.contract.ts`; runtime writeri koriste te konstante. Budžet je rezerviran i za `__unmatched__`, a gate računa iz aktualnog route manifest-a. |
| Route label ne sadrži request vrijednosti | Normalizer uzima samo framework route template; URL/query i literal UUID/numeric ID ne prolaze gate. Nepoznata ruta mapira se na bounded fallback. |
| W3C kontekst se validira i ograničava | `trace-context.ts` odbacuje netipične i prevelike headere, koristi W3C propagator za sintaksu i pravi non-recording child context; tracestate i serialized BullMQ metadata imaju dužinske granice. |
| Granica API → job → worker je minimalna | BullMQ adapter serijalizira samo `traceparent`/`tracestate`; worker obnavlja parent context, a neispravan metadata fail-closed na kontekstualno stajanje (bez povjerenja u proizvoljna polja). Nema kopiranja request headera, bodyja ili job payloada. |
| Real Redis test nije tiho izostavljen | Propagation integration spec je u isolated integration runneru; harness test potvrđuje registraciju. CI finalni PR run imao je uspješan PostgreSQL + Redis job. Lokalno je taj spec očekivano skipped jer nema `REDIS_HOST`; ne tvrdim lokalni real-Redis prolaz. |
| Scope ostaje precizan | Implementacija propagira context, ali ne dodaje span exporter, collector, sampling policy ili vanjski tracing backend. Nema DB migracije ni produkcijske DB operacije. |

**Nezavisni lokalni dokaz:** `nest build` prošao; `metrics:cardinality:check` prošao na aktualnom manifestu (**514 jedinstvenih ruta + fallback = 515/768**, HTTP series **36.864/40.000**, Redis keys **1.754/2.000**); cardinality guard **3/3**, integration harness **30/30**, wiring check (**99 controllera / 642 rute / 3 globalna providera**), wiring tests **14/14**, traceability **700/700**. Ciljani observability Jest selection imao je **13 passed / 1 skipped** (real Redis integration spec); ESLint nad relevantnim fajlovima `--max-warnings=0` čist. PR #209 CI i real-Redis pre-merge integration su nezavisno potvrđeni na GitHubu kao zeleni.

Kombinovani pregled nije našao regresiju ni konkretan nedostatak koji bi tražio funkcionalni fix. Post-review closeout i aktuelni test brojevi evidentirani su u ovom odjeljku; W1.15 implementacijski scope nije proširen. Dokumentacijski post-review je otvoren kao PR [#222](https://github.com/mudzy992/help-desk-enterprise/pull/222); CI se prati odvojeno od historijskog PR #209.
