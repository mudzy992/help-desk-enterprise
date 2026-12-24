# W9.10 — `BA-health-10`: controller, delivery, cancellation i curenje resursa

**Paket:** W9.10 — realni HTTP acceptance za health controller i bounded cancellation/resource ownership<br>
**Nalaz:** `BA-health-10` (P2) — integracijski dokazi za controller, isporuku odgovora, otkazivanje i resurse<br>
**Preduslov:** W9.9 (`BA-health-09`) zatvoren nakon mergea PR-a #242; detalji u [paketu 504](504-w99-ba-health-09-anonymous-health-ingress-budget.md).<br>
**Status:** implementacija testova i lokalni statički/unit gateovi završeni; BA nalaz ostaje otvoren do prolaza disposable PostgreSQL + Redis CI integracije na aktuelnom PR SHA-u.<br>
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
- Redis cancellation ponavlja blokirani `BLPOP` tri puta preko `withTimeout` + `withReadinessRedisProbe`, traži `flags=b` u `CLIENT LIST` prije timeouta, zatim potvrđuje da svaki named socket nestaje i da servis odmah odgovara na `PING`.
- `backend/scripts/run-isolated-integration.mjs` registruje novi suite; `backend/scripts/run-isolated-integration.test.mjs` ima izričit W9.10 registration assertion pored global dormant-suite guarda.

## Lokalna provjera

- `npx jest --runInBand src/modules/health --coverage=false` — **8 suiteova passed, 59 testova passed; 5 integration suiteova skipped / 18 testova skipped**, jer sandbox nema `PRIVACY_IT_DATABASE_URL`, `REDIS_HOST`, PostgreSQL, Redis server ni Docker. W9.10 integration file se preveo u Jestu, ali nije izvršio svoja tri testa lokalno; skip se ne računa kao real acceptance.
- `npm run build` (`nest build`) — passed.
- `npx eslint src/modules/health/health-controller.integration.spec.ts --max-warnings=0` — passed.
- `npm run test:integration-harness` — **35/35**; W9.10 suite je registrovan, a globalni guard potvrđuje da svaki real-DB suite u `src/` ima runner entry.
- Real PostgreSQL/Redis probe, pg_stat_activity resource assertion, live Redis client cancellation i full `npm run test:integration` nisu pokrenuti lokalno. CI disposable PG+Redis run ostaje acceptance gate.
- `git diff --check` i završni whitespace scan novih W9.10 fajlova — prošli nakon čišćenja suitea i traceability/documentation ažuriranja.

## Granice i status

- Nema runtime/controller promjene, Prisma migracije, deployment konfiguracije ni production podataka.
- W9.1 cancellation proof ostaje zaseban postojeći dokaz; W9.10 ga dopunjuje HTTP status/body deliveryjem, istovremenim stvarnim controller pozivima i ponovljenim leak provjerama.
- W9.9 je zatvoren na merge commit `fbd767a1c612e2fd010fc31ff2e262f87420710d`; W9.10 je sada aktivan.
- `BA-health-10` ostaje **otvoren** dok integration suite stvarno ne prođe na PostgreSQL + Redis CI jobu i taj rezultat ne bude vezan uz trenutni PR SHA. Lokalni build/unit/harness prolazi nisu zamjena za taj acceptance.

**Sljedeći korak:** PR CI mora izvršiti `src/modules/health/health-controller.integration.spec.ts` u disposable PG+Redis runneru i potvrditi green `Backend PostgreSQL + Redis integration`; zatim se ažuriraju audit/registar/ledger kao W9.10 closeout. Do tada W9.11 se ne započinje.
