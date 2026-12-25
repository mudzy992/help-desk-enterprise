# W9.10 — `BA-health-10`: controller, delivery, cancellation i curenje resursa

**Paket:** W9.10 — realni HTTP acceptance za health controller i bounded cancellation/resource ownership<br>
**Nalaz:** `BA-health-10` (P2) — integracijski dokazi za controller, isporuku odgovora, otkazivanje i resurse<br>
**Preduslov:** W9.9 (`BA-health-09`) zatvoren nakon mergea PR-a #242; detalji u [paketu 504](504-w99-ba-health-09-anonymous-health-ingress-budget.md).<br>
**Status:** W9.10 je zatvoren nakon mergea PR-a #243 u `master` kao `d4cb91099aaef81dc10a86e164db0a3d533923c9`. Finalni PR CI `51576490038` attempt 2, post-merge push CI `51584474038` i targeted E2E dispatch `51587163744` su zeleni; nema runtime promjene ni DB migracije.<br>
**DB migracije:** nema; bez izmjene runtime ponašanja.

## Opseg i acceptance

W9.10 dodaje stvarni HTTP/DI sloj preko `HealthController`, uz disposable PostgreSQL i real Redis/BullMQ u postojećem izolovanom integration runneru. Dokaz treba povezati:

1. **Controller i HTTP isporuku:** liveness, readiness i worker endpointi vraćaju ugovorene HTTP statuse i sanitizovan JSON; readiness `starting`/`draining` ostaje 503 bez dependency rada, a `ready` nakon stvarnih dependency probeova daje tačan status.
2. **Stanje degraded:** stvarni PostgreSQL lock zadržava `AppSetting` write; probe ga mora otkazati po statement deadlineu i isporučiti `200 degraded` sa zatvorenim `database_write` razlogom, a ne timeout/exception detalje.
3. **Oporavak i curenje:** nakon više istovremenih HTTP probeova nema aktivnog ili idle-in-transaction PG rada, nema čekalaca u `pg.Pool`, broj sessiona ostaje unutar postavljenog pool cap-a, write-probe redovi se rollbackuju, a queue nema zaostale probe jobove. Po otpuštanju locka isti Prisma pool mora uspješno odgovoriti na novom readiness zahtjevu.
4. **Redis otkazivanje i socket leak:** tri stvarna blokirana `BLPOP` probea prekidaju se zatvaranjem isključivih Redis klijenata; server više ne vidi imenovane cancelled klijente, ukupan client count se vrati na baseline i naredni `PING` uspije.
5. **CI registracija:** novi `.integration.spec.ts` mora biti naveden u `run-isolated-integration.mjs`; repo guard odbija dormantne ili nepostojeće integration specove.

Test koristi jedinstven PostgreSQL `application_name`, zaseban Redis key prefix i zaseban BullMQ prefix. Ne mijenja migracije, trajne Redis namespaceove ni stvarne health probe odgovore. WebSocket adapter i audit-anchor su namjerno stubovani na healthy granicu: ovaj paket dokazuje HTTP kontroler i njegov stvarni PostgreSQL/Redis/BullMQ readiness put, ne njihove zasebne capability ugovore koji pripadaju drugim paketima.

## Implementacija

- `backend/src/modules/health/health-controller.integration.spec.ts` podiže pravu Nest HTTP aplikaciju s produkcijskim `HealthController`, real Prisma PostgreSQL adapterom i Redis/BullMQ konekcijama; web adapter health status je eksplicitno test-fixture granica.
- Zdravi acceptance poziva `/health`, `/health/ready` i `/health/worker` preko `fetch()`. Provjerava lifecycle 503 prije probea, `ready` odgovor nakon migracijskog sentinel-a i DB write/read/rollback + Redis `PING` + stvarnog BullMQ add/read/remove probea, worker heartbeat odgovor, te drain 503 uz liveness 200.
- Cancellation acceptance drži PostgreSQL `ACCESS EXCLUSIVE` lock nad `public."AppSetting"` i šalje tri istovremena stvarna HTTP `/health/ready` zahtjeva. Observer pool ima odvojen drugi slot za `pg_stat_activity` dok je prvi client zadržan na locku. Svi zahtjevi moraju završiti u ograničenom vremenu kao `degraded`/`database_write`; `pg_stat_activity`, `pg.Pool.waitingCount`, pool cap, probe-row/queue cleanup i povratak Redis client counta na baseline provjeravaju da ne ostaje rad iza odgovora. Nakon otpuštanja locka novi controller kroz isti Prisma pool mora vratiti `ok`.
- Redis cancellation ponavlja blokirani `BLPOP` tri puta preko `withTimeout` + `withReadinessRedisProbe`, traži `flags=b` u `CLIENT LIST` prije timeouta, pa nakon timeouta čeka uklanjanje named socket-a i settlement command finalizera prije provjere statusa konekcije, baseline client counta i uspješnog `PING`.
- `backend/scripts/run-isolated-integration.mjs` registruje novi suite; `backend/scripts/run-isolated-integration.test.mjs` ima izričit W9.10 registration assertion pored global dormant-suite guarda.

## Lokalna provjera

- `npx jest --runInBand src/modules/health --coverage=false` — **8 suiteova passed, 59 testova passed; 5 integration suiteova skipped / 18 testova skipped**, jer sandbox nema `PRIVACY_IT_DATABASE_URL`, `REDIS_HOST`, PostgreSQL, Redis server ni Docker. W9.10 integration file se preveo u Jestu, ali nije izvršio svoja tri testa lokalno; skip se ne računa kao real acceptance.
- `npm run build` (`nest build`) — passed.
- `npx eslint src/modules/health/health-controller.integration.spec.ts --max-warnings=0` — passed.
- `npm run test:integration-harness` — **35/35**; W9.10 suite je registrovan, a globalni guard potvrđuje da svaki real-DB suite u `src/` ima runner entry.
- `npm run wiring:check` — prošao: **99 controllera / 642 ruta**.
- `npm run audit:traceability` — **700/700**, P1=175 / P2=372 / P3=153; **492 zatvoreno / 208 otvoreno**, registar usklađen. `npm run audit:traceability:test` — **24/24**.
- Docs guard `node scripts/check-docs-content.mjs` — **32 stranice / 8 prevoda / 10 provjera**; `node --test scripts/check-docs-content.test.mjs` — **9/9**.
- Lokalni real PostgreSQL/Redis probe, pg_stat_activity assertion, live Redis cancellation i full `npm run test:integration` nisu dostupni; W9.10 fokusirani Jest i dalje preskače 3 testa bez `PRIVACY_IT_DATABASE_URL`/`REDIS_HOST`. To nije acceptance.
- `git diff --check` i završni whitespace scan novih W9.10 fajlova — prošli nakon čišćenja suitea i traceability/documentation ažuriranja.

## Disposable CI acceptance

- PR #243 CI run [`51571247202`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51571247202) na testiranom SHA-u `3baa71ef17b34bd4f232818659fc1146518c561e` je **success**. Disposable PostgreSQL + Redis job [`159390441480`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51571247202/job/159390441480) izvršio je svih **165 registriranih suiteova**, uključujući W9.10 controller suite nad PostgreSQL, Redis i BullMQ.
- Prvi integration pokušaj [`51566211740`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51566211740), job `159373532915`, završio je **164/165** suiteova: nakon otkazivanja Redis socket-a test je prerano očekivao da command finalizer već bude settled. Test sada čeka uklanjanje imenovanog klijenta iz Redis `CLIENT LIST`, zatim bounded-waita finalizer settlement.
- Finalni PR head `350111ebb637477c386ebb726d4bff1be7a7befc` prošao je CI [`51576490038`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51576490038), **attempt 2 success**. PG+Redis job [`159425776402`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51576490038/job/159425776402) prošao je **165/165** suiteova; E2E critical job `159425775987` i CI gate `159432049119` su success. Attempt 1 E2E je pao na runner `UND_ERR_CONNECT_TIMEOUT` prema `api.desk.ba101.top`; attempt 2 je prošao. Perf smoke [`51576490077`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51576490077) je success.
- PR #243 je mergean u `master` kao [`d4cb91099aaef81dc10a86e164db0a3d533923c9`](https://github.com/mudzy992/help-desk-enterprise/commit/d4cb91099aaef81dc10a86e164db0a3d533923c9). Post-merge push CI [`51584474038`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51584474038) je **success**; E2E deployment-wait, E2E critical job `159438469385` i CI gate `159444488085` prošli su. PostgreSQL + Redis push job je `skipped` prema workflow pravilima; real integration acceptance je PR job iznad.
- Targeted E2E `workflow_dispatch` [`51587163744`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51587163744), `specs=10,18,22`, `retries=0`, je **success** (E2E job `159444756027`, CI gate `159448759653`). To je opći smoke na workflow-attested disposable E2E okruženju, ne browser acceptance za health controller; `health` je infra površina bez direktno mapiranog browser speca.

## Granice i status

- Nema runtime/controller promjene, Prisma migracije, deployment konfiguracije ni production podataka.
- W9.1 cancellation proof ostaje zaseban postojeći dokaz; W9.10 ga dopunjuje HTTP status/body deliveryjem, istovremenim stvarnim controller pozivima i ponovljenim leak provjerama.
- PR #243 je mergean u `master` kao `d4cb91099aaef81dc10a86e164db0a3d533923c9`; nema tvrdnje o production deployu.
- Tehnički acceptance za `BA-health-10` je zatvoren prema PR #243 finalnom headu `350111ebb637477c386ebb726d4bff1be7a7befc` i finalnom post-merge evidenceu iznad. Lokalni real-service Jest skipovi nisu acceptance; post-merge PG+Redis job je skipped po push pravilu, a nema production deployment tvrdnje.

Naredni paket nakon W9.10 closeouta bio je W9.11 (`BA-health-11`, P3) — provjeriti `Cache-Control: no-store` na svim health odgovorima, uključujući greške. W9.11 je naknadno prihvaćen i zatvoren kroz PR #244 CI `51611145868`, Perf `51611145856`, merge `211e35ab8d6c7fed04fba974a81b6dfb17accef4` i post-merge CI `51616171618`; detalji su u [paketu 506](506-w911-ba-health-11-health-cache-control.md). W9.12 je kasnije zatvoren nakon PR #245 CI `51621368357`, Perf `51621368289`, mergea `c5d8cf293954bba9e30a9b759dc62f6302d87431` i post-merge CI `51627174804`; W9.13–W9.15 su također zatvoreni. Sljedeći nezapočeti paket je W9.16 (`BA-obs-02`, P1); prije implementacije ponoviti Fazu 0 prema [živom handoffu](../EXECUTION-PLAN-REMAINING.md).
