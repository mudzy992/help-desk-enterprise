# W1.13 — `BA-xcut-11`: DB timeout i query instrumentation kroz transakcije

**Datum:** 2026-10-29
**Val:** 1 (production safety perimeter), Faza 4
**Nalaz:** `BA-xcut-11` (P2) — „DB timeout/instrumentation ne pokriva kompletno lock/transaction/dedicated-client ponašanje"

## 1. Nalaz

`createInstrumentedPool` je brojao pozive samo na `pool.query`. `@prisma/adapter-pg` koristi drugi put za interactive Prisma transakcije: uzme `PoolClient` sa `pool.connect()` i šalje `BEGIN`, SQL upite i `COMMIT` direktno kroz `client.query`. Ti upiti nisu prolazili kroz wrapper, pa je `db_queries_per_request` bio **donja granica** baš za rute koje grupišu read/write operacije u transakciju.

To nije bilo samo pogrešno brojanje reda veličine. Monitoring je mogao prijaviti „0 DB upita" za zahtjev čiji su svi SQL iskazi izvršeni unutar `$transaction`, a query-budget warning nije vidio ni radni upit ni transaction-control iskaze.

Timeout postavke su već bile dio W1.2 ugovora: `statement_timeout`, `lock_timeout` i `idle_in_transaction_session_timeout` se postavljaju u PostgreSQL startup opcijama svakog pool connectiona — uključujući connection koji Prisma checkouta za interaktivnu transakciju. Međutim, realni DB dokaz nije pinovao te vrijednosti na transaction clientu niti je pokazao stvarni statement/lock cancel.

## 2. Popravka

`createInstrumentedPool` sada sluša `pg.Pool` događaj `connect` i jednom omota `PoolClient.query`:

- događaj se emituje za novi fizički client prije nego što se vrati calleru;
- `pool.query(...)` unutar `pg` delegira stvarno izvršavanje tom istom `client.query`, pa se obični pool upit i eksplicitno checked-out client/transakcija broje na **jednoj** granici, bez dvostrukog brojanja;
- `WeakSet` čuva idempotentnost omota ako se ista client referenca ponovo prijavi;
- request ID se čita pri izvršavanju iskaza (`AsyncLocalStorage`), pa i `BEGIN`/`COMMIT` unutar requesta ulaze u njegov broj;
- kada je `DB_QUERY_TRACE=true`, zapisuje se samo zatvoren, bezbjedan label (`SELECT`, `SELECT:Ticket`…), nikad SQL tekst ni bind parametri. Standardno query-count mjerenje ne zavisi od trace flag-a.

**Timeout ugovor se ne mijenja.** `loadDatabasePoolConfiguration` validira `DB_STATEMENT_TIMEOUT_MS`, `DB_LOCK_TIMEOUT_MS` i `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS`, a `toDatabasePoolConfig` ih šalje kao startup opcije na svaki pooled client. W1.13 dokazuje te vrijednosti *unutar Prisma interactive transakcije* i stvarno ponašanje statement/lock prekida. Nije uveden univerzalni wall-clock deadline za svaku `$transaction`: Prisma interactive transakcije i dalje koriste eksplicitni per-call `timeout` tamo gdje ga poslovni tok zadaje; DB postavke ovdje ograničavaju statement, čekanje locka i idle-in-transaction.

## 3. Dokaz

### Unit

- `create-instrumented-pool.spec.ts`: tri iskaza `BEGIN`/`SELECT`/`COMMIT` preko checked-out clienta daju tačno **3**; isti client nije dvaput omotan; opt-in trace vraća samo `SELECT:Ticket`, bez bind vrijednosti;
- `load-database-pool-configuration.spec.ts`: konfiguracija čita lock i idle-transaction overridee i odbija vrijednosti izvan dozvoljenog raspona;
- lokalno ciljano: četiri DB unit suitea, **21/21** prošlo;
- `run-isolated-integration.test.mjs`: **29/29** prošlo; globalni guard već zahtijeva da svaki `*.integration.spec.ts` u `src/` bude na izolovanoj CI listi.

### Real PostgreSQL (`database-instrumentation.integration.spec.ts`)

Novi spec se izvršava u izolovanoj bazi kroz `run-isolated-integration.mjs` i pokriva tri slučaja:

1. kroz `PrismaPg` interactive transaction čita `current_setting` i potvrđuje da su `statement_timeout=1000 ms`, `lock_timeout=300 ms` i `idle_in_transaction_session_timeout=10000 ms` stvarno na dedicated connectionu;
2. `SELECT pg_sleep(3)` se otkazuje SQLSTATE `57014`, a drugi client koji čeka isti transaction-level advisory lock dobija SQLSTATE `55P03` unutar konfigurisanog lock budgeta;
3. obični `pool.query` se broji tačno jednom, a interactive transakcija sa dva `SELECT`-a daje tačno četiri iskaza (`BEGIN` + dva upita + `COMMIT`); trace nema vrijednosti parametara.

Ovo je real-PostgreSQL dokaz, ne fake pool. Bez `PRIVACY_IT_DATABASE_URL` spec se u lokalnom Jest-u čisto preskače. PR CI run [49360750526](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49360750526) izvršio je izolovane real-PostgreSQL suiteove i PostgreSQL + Redis job je prošao; time je ovaj spec izvršen na pravoj bazi.

**Prvi release-gate run je bio crven prije rekalibracije.** Perf smoke [49360750578](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49360750578) prošao je 12/12 k6 latency/HTTP pragova, ali query-budget korak izmjerio je prosjek **2.697** preko **51.466** aplikacijskih zahtjeva (p95 8, max 60), iznad stare 2.1 granice izvedene iz nepotpunog brojača. Vlasnik je 2026-10-29 odobrio evidence-based rekalibraciju: `2.697 × 1.2 = 3.2364`, pa je `DB_QUERY_BUDGET` postavljen na **3.24**; detalj i razlog su u [`PERF_BUDGETS.md` §5.5](../../../PERF_BUDGETS.md).

Novi gate je prošao u perf runu [49373117441](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49373117441): avg **2.687 / 50.914** zahtjeva, p95 8, max 60, i 12/12 k6 pragova. Pre-merge CI run [49373117541](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49373117541) prošao je PostgreSQL + Redis (uključujući W1.13 real-Postgres spec), backend build/test, frontend, container/supply-chain, docs guard, CI gate i mapirani critical-flow E2E. PR [#205](https://github.com/mudzy992/help-desk-enterprise/pull/205) je merged u `master` kroz commit [`82eb882`](https://github.com/mudzy992/help-desk-enterprise/commit/82eb8826507c2aedde0c996c2404ac401a7f5fa1). Post-merge CI run [49379235469](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49379235469) prošao je; PG+Redis korak je bio skipped poslije mergea (pre-merge PG dokaz je passed), a mapirani critical-flow E2E je prošao. **Full E2E suite nije pokrenut ručno** i ostaje za kraj vala.

## 4. Granica

- Brojač obuhvata iskaze koji prolaze kroz **pool klijenata** koji mu je predat. Direktno kreirani `new PrismaPg({ connectionString })` u pojedinačnom CLI-ju ili testu nije automatski isti instrumented pool; W1.13 zatvara produkcijski `PrismaService`/API-worker put, ne uvodi globalni factory za svaki ad-hoc CLI client.
- Query count uključuje transaction-control iskaze (`BEGIN`, `COMMIT`, eventualni `ROLLBACK`), jer su to stvarni DB round-tripovi; query-budget pragovi zato treba da se čitaju kao iskazi, ne samo Prisma model operacije.
- `DB_QUERY_TRACE` ostaje opt-in i uzorkovan; nema sirovog SQL-a, bind vrijednosti ili visokokardinalnih SQL stringova u logu.
- DB-side slow-query/lock-age korelacija i distributed trace propagation ostaju odvojeni observability opseg (`BA-xcut-21`), ne dio ovog nalaza.
- Nema migracije ni promjene šeme.

## 5. Nezavisna post-review provjera (W1.13 closeout)

Pregledani su prvobitni nalaz `BA-xcut-11`, PR #205, `PrismaService`/`PrismaPg` wiring, pool creation, `PoolClient` wrapper, request-ID AsyncLocalStorage, request metrics middleware, timeout config i real-PostgreSQL integration suite.

| Zahtjev | Nalaz pregleda |
|---|---|
| Pokriti Prisma interactive transakcije i ordinary pool queries | Pool `connect` event omota svaki novi `PoolClient.query` jednom; `pool.query` delegira na isti client. `WeakSet` čuva idempotentnost, a integration test provjerava tačan broj `BEGIN` + dva upita + `COMMIT`. |
| Sačuvati korelaciju requesta kroz transakcijske pozive | Query wrapper čita request ID pri samom pozivu `client.query`; real-Prisma test izvršava transakciju unutar AsyncLocalStorage scope-a i provjerava njen zaseban brojač/trace. |
| Dokazati stvarne timeout vrijednosti i ponašanje | Startup opcije su vezane na svaki pooled connection; real PostgreSQL test čita tri `current_setting` vrijednosti kroz interactive transaction, zatim dokazuje SQLSTATE `57014` za statement timeout i `55P03` za lock timeout. |
| Ne izložiti SQL ni bind vrijednosti u trace-u | Trace je opt-in, uzorkovan i ograničen na operation/table label; unit i real-DB testovi provjeravaju da bind vrijednosti ne ulaze u output. |
| Ne brojati isti pool query dvaput | Counting je na `PoolClient.query`, ne istovremeno na poolu i clientu; test pokriva pool i checked-out client put. |
| Poštovati namjernu granicu | Brojač je broj `pg` `query()` poziva / DB round-trip pokušaja koje koristi Prisma pool, uključujući `BEGIN`/`COMMIT`; ne pokušava parsirati više SQL naredbi spojenih u jedan raw query string u više logičkih iskaza. Ad-hoc `Pool` kreiran van produkcijskog PrismaService nije obuhvaćen. Ove granice su sada eksplicitne, ne predstavljaju neimplementiran produkcijski zahtjev u W1.13. |
| Opravdati query-budget prag | `3.24` je evidence-based warning prag uz 20% prostor iznad izmjerenog prosjeka nakon ispravke brojača; nije DB timeout ni hard limit. Vlasničko odobrenje i izvorna mjerenja ostaju navedeni u `PERF_BUDGETS.md` §5.5. |

**Zaključak:** nije nađeno funkcionalno odstupanje od traženog nalaza, neprimijenjen timeout ugovor ili neprofesionalna arhitekturna skraćenica. Implementacija ispravno mjeri pozive na Prisma pool granici, a ne pokušava rekonstruisati broj SQL komandi iz proizvoljnog SQL teksta. Nema potrebnog koda za popravku; post-review je pojasnio mjernu jedinicu i ograničenje, čime sprečava pretjerano tumačenje metrike.

**Nezavisni dokazi:** PR #205 je prošao Backend PostgreSQL + Redis integration (run [49373117541](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49373117541), job 151951197633), backend build/test, container, frontend, docs i CI gate; perf smoke [49373117441](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49373117441) prošao je 12/12 k6 pragova uz query budget. U ovom prolazu lokalno su prošla 21 ciljano unit testa; 3 real-PostgreSQL testa su se čisto preskočila jer lokalni `PRIVACY_IT_DATABASE_URL` nije postavljen. ESLint nad relevantnim fajlovima i isolated integration harness 30/30 su prošli. CI run #49373117541 je stvarni DB dokaz; lokalno preskakanje nije predstavljeno kao prolaz integracije.

**Status:** W1.13 (`BA-xcut-11`) je implementiran i nezavisno pregledan. Post-review closeout je evidentiran u [PR #220](https://github.com/mudzy992/help-desk-enterprise/pull/220). Nema produkcijske DB operacije ni migracije.
