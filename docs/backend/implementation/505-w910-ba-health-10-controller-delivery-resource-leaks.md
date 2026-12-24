# W9.10 — `BA-health-10`: controller, delivery, cancellation i curenje resursa

**Paket:** W9.10 — realni HTTP acceptance za health controller i bounded cancellation/resource ownership<br>
**Nalaz:** `BA-health-10` (P2) — integracijski dokazi za controller, isporuku odgovora, otkazivanje i resurse<br>
**Preduslov:** W9.9 (`BA-health-09`) zatvoren nakon mergea PR-a #242; detalji u [paketu 504](504-w99-ba-health-09-anonymous-health-ingress-budget.md).<br>
**Status:** implementacija je završena, a disposable PostgreSQL + Redis acceptance je prošao u PR #243 CI runu `51571247202` na testiranom SHA-u `3baa71ef17b34bd4f232818659fc1146518c561e`. BA nalaz ostaje otvoren do mergea PR-a; nema runtime promjene ni DB migracije.<br>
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
- Lokalni real PostgreSQL/Redis probe, pg_stat_activity assertion, live Redis cancellation i full `npm run test:integration` nisu dostupni; W9.10 fokusirani Jest i dalje preskače 3 testa bez `PRIVACY_IT_DATABASE_URL`/`REDIS_HOST`. To nije acceptance.
- `git diff --check` i završni whitespace scan novih W9.10 fajlova — prošli nakon čišćenja suitea i traceability/documentation ažuriranja.

## Disposable CI acceptance

- PR #243 CI run [`51571247202`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51571247202) na SHA-u `3baa71ef17b34bd4f232818659fc1146518c561e` je **success**; disposable PostgreSQL + Redis job [`159390441480`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51571247202/job/159390441480) prošao je za **27m52s**. CI izvršio izolovani integration runner sa svih **165 registriranih suiteova**, uključujući W9.10 controller suite; health suite je prošao nad stvarnim PostgreSQL-om, Redisom i BullMQ-om.
- Prvi CI pokušaj `51566211740`, PG+Redis job `159373532915`, završio je **164/165** suiteova: W9.10 je stvarno izvršio blocked-`BLPOP` scenario, ali je assertion odmah nakon `withTimeout` race-a tražio da Redis work-finalizer već bude settled. Timeout signal i zatvaranje socket-a su asinkroni u odnosu na odbijanje outer Promise-a; zato je test prerano provjeravao `workSettled`.
- Test je pooštren tako da prvo sačeka nestanak imenovanog klijenta iz Redis `CLIENT LIST`, pa bounded-waitom potvrdi settlement command finalizera. Na sljedećem PR head SHA-u integration runner je prošao; nijedan integration suite nije preskočen ili izostavljen.
- Isti CI run je imao backend build/full test, frontend, Docs guard, container/supply-chain, E2E critical flows i CI gate **success**; Perf smoke run [`51571247138`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51571247138) je također prošao. Nema post-merge dokaza jer PR #243 još nije mergean.

## Granice i status

- Nema runtime/controller promjene, Prisma migracije, deployment konfiguracije ni production podataka.
- W9.1 cancellation proof ostaje zaseban postojeći dokaz; W9.10 ga dopunjuje HTTP status/body deliveryjem, istovremenim stvarnim controller pozivima i ponovljenim leak provjerama.
- W9.9 je zatvoren na merge commit `fbd767a1c612e2fd010fc31ff2e262f87420710d`; W9.10 real-service acceptance je sada zelen, ali PR #243 ostaje otvoren.
- Tehnički acceptance za `BA-health-10` je zadovoljen na testiranom PR SHA-u `3baa71ef17b34bd4f232818659fc1146518c561e`; nalaz ostaje **otvoren do mergea**, u skladu s paketnim PR → CI → merge pravilom. Ne tvrdi se post-merge ni production deployment acceptance.

**Sljedeći korak:** review/merge PR-a #243. W9.11 ne počinje prije zatvaranja W9.10 paketa.
