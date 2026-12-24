# W9.1 — `BA-health-01`: Otkazivanje DB/Redis readiness probe operacija

**Nalaz:** `BA-health-01` (P1) — `withTimeout` je prekidao čekanje, ali ostavljao DB/Redis operaciju aktivnom.<br>
**Datum:** 2026-10-29<br>
**Stanje:** `BA-health-01` je zatvoren nakon PR CI-ja `51056443190` i stvarne PostgreSQL + Redis integracije na testanom SHA-u `70eee3826de70c13d68644adbd96fab8355f91bd`. PR #233 je naknadno mergean u `master` kao `10b83e594d499d7cfdba13d27db4d965c15b79c4`; post-merge master CI `51071904197` je prošao. PostgreSQL + Redis job je post-merge preskočen po scopeu; stvarna integration acceptance je PR job `157641582802`. Nema DB migracije ni potvrde produkcijskog deploymenta.<br>
**Opseg:** samo `BA-health-01`; `BA-health-02` ostaje zaseban W9.2 nalaz.

## Uzrok i acceptance

`Promise.race` vraćao je timeout bez otkazivanja underlying rada. Periodično pozivanje javnih health ruta moglo je zato ostavljati Prisma upite, Redis komande ili BullMQ operacije aktivnim nakon što je HTTP provjera već završila. Acceptance traži stvarno ograničen DB/Redis rad, regresijski test koji pada na baznom kodu i prolazi nakon izmjene, te PostgreSQL/Redis dokaz kroz CI ili dokumentovanu prepreku.

## Implementacija

- `withTimeout` sada prosljeđuje `AbortSignal`, a na isteku roka ga otkazuje uz isti generički timeout. Otkazivanje je kooperativno; rad koji ne koristi signal mora imati ograničenje specifično za driver.
- `runReadinessDatabaseProbe` izvršava DB readiness upite u interaktivnoj transakciji sa transaction-local PostgreSQL `statement_timeout=1000ms`, `maxWait=500ms` i Prisma transaction timeoutom `1250ms`. Zbroj čekanja i transakcije je ispod javnog 2000 ms roka; politika je lokalna za readiness i ne mijenja globalni pool.
- Readiness Redis `PING`, worker heartbeat `GET` i BullMQ queue probe rade na isključivoj `ioredis.duplicate()` vezi. Timeout signal je zatvara odmah; komande dodatno imaju `commandTimeout` i `maxRetriesPerRequest=0`. Za BullMQ se ioredis `keyPrefix` uklanja, a kanonski queue prefix ostaje u BullMQ konfiguraciji.
- Queue probe koristi process-stable `jobId` radi idempotencije ako je Redis prihvatio upis, ali odgovor je izgubljen. Postojeći `add → read-back → remove` ugovor ostaje isti.
- Javni response shape, statusi, cache TTL i endpointi se ne mijenjaju.

## Granice opsega

- `CachedProbe` implementacija i pravilo pokretanja novog worka poslije TTL-a nisu izmijenjeni. `BA-health-02` ostaje otvoren i dodijeljen W9.2; ovo nije odstupanje niti njegovo djelimično zatvaranje.
- Ostali `withTimeout` korisnici iz `ops-health`/CLI-ja nisu prevezani na readiness adaptere i ostaju u vlastitim audit opsezima.
- Nema Prisma sheme, migracije, deployment promjene ni korisničkog interfejsa.

## Regresijski i lokalni dokaz

- **Crveno prije izmjene:** testovi iz ovog paketa pokrenuti su protiv baznog `health-probes.ts` sa SHA `0df851c6e83f286d13780a5de56b7f426c4064b9`. Rezultat: **11 prošlo / 3 palo / 14 ukupno**; abort signal nije dostavljen, underlying fake rad ostao je aktivan, a ponovljeni timeouti su povećali aktivan rad.
- **Zeleno nakon izmjene:** `npm test -- --runInBand src/modules/health` — **5 suiteova prošlo, 34 testa prošla; 2 integracijska suitea / 6 testa preskočena** zbog nedostupnih lokalnih PostgreSQL/Redis varijabli.
- Fokusirani unit skup (health probes, DB write probe, readiness DB helper i Redis wrapper): **4 suitea / 29 testova prošli**.
- `npm run test:integration-harness`: **30/30** testova; novi `health-probe-cancellation.integration.spec.ts` je registrovan u isolated runneru.
- `npm run build` (`nest build`): **prošlo**.
- `npm run lint -- --max-warnings=0`: **prošlo, 0 upozorenja**.
- `npm run wiring:check`: **99 controllera / 642 ruta**, prošlo.
- `npm run audit:traceability -- --write`: plan generisan, **700 nalaza, 483 zatvoreno / 217 otvoreno**, registry/master/audit README usklađeni. Validacija `npm run audit:traceability`: **700/700**, P1=175/P2=372/P3=153, owner/val potpuni, 483 zatvoreno / 217 otvoreno.
- Dokumentacijski gateovi: `node scripts/check-docs-content.mjs` **32 stranice / 8 prevoda / 10 provjera OK**; `node --test scripts/check-docs-content.test.mjs` **9/9**; `node --test scripts/check-backend-findings.test.mjs` **24/24**; `git diff --check` prošao. Prvi `--write` pokušaj nakon statusnog zatvaranja odbio je neusaglašen red registra (`otvoreno` vs `zatvoreno`); red registra je korigovan, pa su generisanje i validacija prošli.

### Integracija i lokalno ograničenje

Novi realni testovi su:

- `database-write-probe.integration.spec.ts` — `pg_sleep(10)` mora biti prekinut PostgreSQL `statement_timeout`-om, a isti Prisma client/pool mora potom odgovoriti na `SELECT 1`.
- `health-probe-cancellation.integration.spec.ts` — realni Redis `BLPOP` se prekida zatvaranjem probe veze, naredni `PING` se oporavlja, a stvarni BullMQ probe job se čita i uklanja.

Lokalni pokušaj ciljanih integracija završio je sa **2 suitea / 6 testova preskočenih** jer `PRIVACY_IT_DATABASE_URL`, `DATABASE_URL`, `REDIS_HOST` i `REDIS_PORT` nisu postavljeni; sandbox nema `docker`, niti lokalne `redis-server`/PostgreSQL binarne. Jedan raniji lokalni start završio je `ERR_INVALID_URL` jer je `DATABASE_URL` bio undefined; to nije testni rezultat. PR CI run [`51050901026`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51050901026), disposable PostgreSQL + Redis job `157622720768`, pokrenuo je realni integracijski runner: **160/161 suite prošao**; preostali W9.1 suite pao je samo na assertionu `health-probe-cancellation.integration.spec.ts:108`: BullMQ `Queue.getJob()` vraća `undefined` za uklonjeni posao, test je tražio `null`. Asercija je promijenjena u `toBeUndefined()`. Retry na SHA `70eee3826de70c13d68644adbd96fab8355f91bd` prošao je u PR CI [`51056443190`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51056443190), PG/Redis job `157641582802` (**28m49s; 161 registrirani suite završio bez greške**), uključujući spori PostgreSQL statement cancellation + pool recovery i real Redis `BLPOP` cancel/recovery + BullMQ add/read/remove cleanup.

## CI, E2E i pre-existing stanje

PR [`#233`](https://github.com/mudzy992/help-desk-enterprise/pull/233). Dva CI pokušaja su sačuvana; prvi pad je bio testna asercija, a ne runtime cancellation greška.

### Prvi pokušaj — korekcija testa

- Head `bc916e30880090dcdcc79618f12d126b74a727ec`, CI run [`51050901026`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51050901026): ukupno `failure`, jer je PG/Redis job pao **160/161 suite** na `Queue.getJob()` vrijednosti `undefined` naspram očekivanog `null`. CI gate `157637166051` je pao propagirajući taj rezultat.
- Ostali glavni poslovi su prošli: Docs `157622720763`, frontend `157622720776`, container/supply chain `157622720818`, backend build/test `157622720955`; `Detect changes` `157622466109` i E2E critical flows `157626821499` također su prošli. E2E je imao **28/28 passed**.
- Perf smoke [`51050900890`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51050900890), job `157622464891`, prošao.
- Namjerno preskočeni poslovi: `157622469621` Disable email channel, `157622469704` Repair four AppSetting duplicates, `157622725212` Settings secret inventory, `157622725907` Read-only service-form pattern inventory, `157626824825` E2E install wizard.
- `gh run view --log-failed` nije mogao preuzeti run log (`EOF` sa results receivera); GitHub annotation je ipak pokazao tačan stack/assertion. Test je ispravljen na `toBeUndefined()`.

### Retry — konačni kodni acceptance

CI-tested code head `70eee3826de70c13d68644adbd96fab8355f91bd`:

- PR CI [`51056443190`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51056443190): ukupno **success**, uključujući Docs guard `157641582784`, Backend build + test `157641583166` (**5m19s**), real PostgreSQL + Redis integration `157641582802` (**28m49s**, **161/161 suite bez greške**), Frontend build + test `157641582863` (**3m26s**), container + supply chain `157641583048` (**5m10s**), Detect changes `157641379079` i CI gate `157666157415` (**success**).
- Stvarni PG/Redis runner izvršio je `database-write-probe.integration.spec.ts` i novi `health-probe-cancellation.integration.spec.ts`; tako su potvrđeni PostgreSQL `statement_timeout` cancellation + pool recovery te real Redis `BLPOP` cancellation/recovery i BullMQ cleanup.
- Mapirani E2E critical flows job `157645411332` prošao: **28 passed, 0 failed, 0 flaky, 0 skipped**. Završni health watchdog je prijavio **2 timeouta od 39 proba** (bez HTTP odgovora nakon 10 s); nijedan test nije pao, a run i CI gate su završili uspješno. To je runner/shared E2E-stack upozorenje na kraju suitea, ne dokaz dostupnosti iz korisničke mreže niti promjena ovog neisporučenog branch koda. Zaseban E2E `workflow_dispatch` nije primjenjiv: UI/response contract nije mijenjan; full E2E ostaje završni W9.0 gate.
- Perf smoke [`51056443185`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51056443185), job `157641379727` (**7m45s**), prošao.
- Namjerno preskočeni poslovi: `157641382109` Disable email channel, `157641382128` Repair four AppSetting duplicates, `157641585949` Settings secret inventory, `157641586867` Read-only service-form pattern inventory i `157645414978` E2E install wizard. Nema drugih neuspjelih poslova u retry runu.

### Raniji master kontekst (nije dokaz za W9.1)

Push CI `51017044206` je prošao, ali PostgreSQL/Redis integration je bio `skipped`; scheduled master run `50998340075` pao je na dependency audit high/critical i E2E, dok su PG/Redis, Docs guard i backend/frontend build/test prošli. Njegov `--log-failed` također je završio sa `EOF`; stari uzroci nisu potvrđeni.

## Evidencija stanja

`BA-health-01` je `zatvoreno (W9.1)` nakon zelenog retry CI-ja i stvarnog PG/Redis integration joba. PR #233 je naknadno mergean kao `10b83e594d499d7cfdba13d27db4d965c15b79c4`; post-merge CI `51071904197` je prošao, a PG/Redis posao je preskočen po scopeu (realna integracija je PR job `157641582802`). Nema migracije ni potvrde produkcijskog deploymenta; rollback je kodni revert. `BA-health-02` i ostali nalazi nisu promijenjeni.

**Sljedeći paket u trenutku W9.1 closeouta:** W9.2 — `BA-health-02` (P2), deterministic single-flight ponašanje `CachedProbe` preko isteka TTL-a; tada još nije bio započet. W9.2 je naknadno zatvoren u paketu 497.
