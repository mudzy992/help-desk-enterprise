# W9.6 — BA-health-06: schema/migration readiness dokaz

**Paket:** W9.6 — `BA-health-06` (P2)<br>
**Status (pre-merge snapshot):** implementirano; PR #239 je otvoren; PostgreSQL/Redis integration, E2E retry, CI gate i Perf su zeleni; merge u tom trenutku još nije izvršen<br>
**Kod commit:** [`c2af21f41f735c2d231db874c50ad99b171f2e7c`](https://github.com/mudzy992/help-desk-enterprise/commit/c2af21f41f735c2d231db874c50ad99b171f2e7c)<br>
**Grana / PR:** `arena/a3b25910-help-desk-enterprise`; [PR #239](https://github.com/mudzy992/help-desk-enterprise/pull/239)<br>
**CI:** PR CI [`51322884835`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51322884835), attempt 2 — success; PostgreSQL + Redis integration i E2E retry prošli. Perf [`51322884794`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51322884794) — success<br>
**DB migracije:** nema

## Nalaz

Nalaz je tvrdio da `SELECT 1` može biti zelen i kada aplikacijska shema/migracije nisu kompatibilne, pa readiness ne potvrđuje potrebne aplikacijske upite. Runtime je već sadržavao odvojeni migration sentinel (`schemaCompatibilityQuery`) i `AppSetting` write/read/rollback probe, uvedene ranijim paketima, ali audit nije bio ažuriran i nije postojao direktan stvarni PostgreSQL integration dokaz za negativna stanja migration ledgera. W9.6 zatvara dokaznu prazninu; ne predstavlja postojeći runtime kod kao novu funkcionalnost.

## Promjena

- Izvučen je `assertSchemaCompatibility()` / `probeSchemaCompatibility()` u produkcijski helper `schema-compatibility-probe.ts`; `HealthController` poziva isti helper kroz postojeći bounded transaction (`maxWait`, PostgreSQL `statement_timeout`, transaction timeout i opcionalni `AbortSignal`). Semantika HTTP odgovora nije promijenjena.
- Dodan je real-PostgreSQL integration spec, registrovan u `run-isolated-integration.mjs`. Spec provjerava migriranu šemu, nedostupan migration ledger, nedostajući latest migration sentinel, nedovršen migration i rollback latest migration.
- Negativne fixture varijante koriste transaction-local temporary table ili `SET LOCAL search_path`; ništa se ne briše ili prepisuje u trajnom `public` migration ledgeru. Nekompatibilan schema check mora fail-closed označiti readiness, vratiti `checks.schema=fail` i preskočiti AppSetting write probe.
- Zdrava realna šema prolazi zajedno sa produkcijskim `AppSetting` insert/read-back/rollback upitom. Njegov transaction rollback ne ostavlja probe red. Postojeći `database-write-probe.integration.spec.ts` dodatno pokriva ponovljivost i read-only transaction failure.

## Dokaz

- Postojeći `health-probes.spec.ts` već je testirao mapiranje mock `checkSchema` greške u fatal readiness failure; W9.6 dodaje stvarni PostgreSQL dokaz za sam migration query i ledger stanja.
- Backend health/AppModule fokusirani run sa `NODE_OPTIONS=--max-old-space-size=3072`: **7 suiteova prošlo / 43 testa passed**; **3 suitea / 11 integracijskih testova skipped** jer ovaj workspace nema `PRIVACY_IT_DATABASE_URL` niti lokalni PostgreSQL/Docker.
- `npm run build` (`nest build`) — prošao.
- `npm run lint` (`eslint . --max-warnings=0`) — prošao bez upozorenja.
- `npm run wiring:check` — **99 controllera / 642 rute**.
- `npm run test:integration-harness` — **30/30 passed**; novi health real-DB spec je registrovan i prihvaćen od guard-a koji zahtijeva registraciju svakog integration suite-a.
- `npm run audit:traceability` nakon svih lokalnih audit/closeout dopuna — **700/700**, **487 zatvoreno / 213 otvoreno**.
- `git diff --check` — prošao.

Lokalno nisu izvršeni real-PostgreSQL negativni slučajevi: za njih je autoritativan izolovani PostgreSQL integration job u PR CI-ju. Ne iznosi se lokalni broj integration testova kao prolazan.

## CI

PR CI [`51322884835`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51322884835), attempt 2, na kodnom SHA-u iznad je **success**. Backend build/test (**5m49s**), stvarni PostgreSQL + Redis integration (**31m53s**), container/supply-chain (**4m08s**), frontend build/test (**3m31s**), E2E critical flows (**11m47s**) i CI gate (**5s**) su **success**. Real PostgreSQL + Redis integration job je prošao; `Run real PostgreSQL integration suites` step je zelen. Mapirani Playwright rezultat: **28 passed / 0 failed / 0 flaky / 0 skipped**. CI health-watch bilježi jedan timeout od 43 `/health` probe, uz oporavak prije kraja posla; nijedan E2E test nije pao u tom intervalu.

Prvi pokušaj E2E u istom runu završio je **27 passed / 1 failed / 0 flaky / 0 skipped**: `63-groups-ou-lifecycle.spec.ts` nije mogao uspostaviti `POST /auth/login` zbog `UND_ERR_CONNECT_TIMEOUT` prema `api.desk.ba101.top:443`. Tada su zabilježena tri timeouta među 41 probom, uz oporavak prije kraja posla. Ovo je zabilježena runner/network putanja, ne dokaz W9.6 schema regresije; retry je uspješan.

Perf [`51322884794`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51322884794) je **success** za **7m42s**: svi k6 pragovi su `ok` (50.898 zahtjeva, avg 2,688 ms, p95 8 ms, max 60 ms; gate 3,24). Lokalni `health-probes.ts` komentar je dodatno provjeren: backend build, ciljani ESLint i fokusirani Jest `health-probes.spec.ts` **19/19 passed**. `git diff --check` je prošao.

U trenutku ovog pre-merge snapshot-a PR #239 je bio **OPEN** i **unmerged**; PR #237 i #238 za W9.5 ostaju **MERGED**. Arena status `pr_open` odgovarao je live GitHub PR stanju; label `pr_open` je tada dodan PR-u. Arena branch-base SHA `1e04c219939cd10bd75f2703ef6823ffb590df86` je predak GitHub `master` i PR heada; tadašnji `master` je bio `5224c1bc5d81ccd7b8b13768b2666193a1e39132`, direktni parent PR heada `c2af21f41f735c2d231db874c50ad99b171f2e7c`. Dakle, razlika je bila napredovanje `master` nakon početne grane, ne neusklađen lineage. Arena status metadata nije direktno mijenjan jer Arena connector nije podržan; ovo bilježi poređenje tadašnjih live refova i PR stanja, ne Arena server-side status write. Merge i post-merge deploy/E2E status provjeravaju se live, odvojeno od ovog CI snapshot-a.

## Docs

Ovaj closeout prati audit 39 (§4, §14–15), W9.0 plan 495, `EXECUTION-PLAN-REMAINING.md`, nalaz `BACKEND-FINDINGS-REGISTER.md`, generisani `backend-findings-plan.json`, `BACKEND-IMPLEMENTATION-MASTER-PLAN.md`, audit README i historijski ledger u `EXECUTION-PLAN-HISTORY.md`. Docs guard je prošao (**32 stranice, 8 prijevoda, 10 provjera**), a tests **9/9**. Backend traceability testovi su **24/24**, migration-policy provjera obuhvatila je **156 migracija**.

## Rizik

Schema sentinel pin-uje tačno `expectedSchemaMigration`; `db:migration-policy:check` provjerava da je taj pin usklađen s posljednjom registrovanom migracijom. Sentinel odbija ledger bez tog uspješno završenog zapisa ili sa migration redom koji je još pending, ali nije introspekcija svake kolone/tabele i ne otkriva proizvoljan ručni drift iza ispravno vođenog migration ledgera. `AppSetting` probe dokazuje jednu potrebnu DML putanju, ne svaki mogući poslovni SELECT/INSERT. DB write i queue write su namjerno `degraded` 200, dok DB/schema/Redis/audit/adapter failure ostaje fatalan 503. Nema DB migracije ni nove javne informacije u response-u.

**Sljedeći paket u trenutku W9.6 closeouta:** **W9.7 — `BA-health-07` (P2)** — Redis `PING` ne dokazuje potrebni SET/TTL/pub-sub/BullMQ capability matrix; W9.7 je zatvoren kasnije prema [paketu 502](502-w97-ba-health-07-redis-capability-matrix.md). W9.11–W9.15 su kasnije zatvoreni; sljedeći nezapočeti paket je W9.16 (`BA-obs-02`, P1). Prije implementacije ponoviti Fazu 0 prema [živom handoffu](../EXECUTION-PLAN-REMAINING.md).
