# W9.3 — BA-health-03: odbacivanje heartbeat-a izvan budućeg clock-skew prozora

**Paket:** W9.3 — `BA-health-03` (P2)<br>
**Status:** `BA-health-03` je zatvoren. Izvorni W9.3 kod je mergean u PR #235 kao `693e6dac8d8cdcda522e05b76be6c6b6b9b84f8d`; cadence-derived formula refactor je uključen u PR #236 s W9.4, a PR #236 je mergean kao `aa3197777e3b11a133bf7637715f470e0cfc8623`. Post-merge CI `51280585865` je prošao; produkcijski deployment nije potvrđen.<br>
**Kodni commit / testani SHA:** [`0e4dffc2ca534d9da14f3682f300089f9aa7ae44`](https://github.com/mudzy992/help-desk-enterprise/commit/0e4dffc2ca534d9da14f3682f300089f9aa7ae44)<br>
**PR:** [#235](https://github.com/mudzy992/help-desk-enterprise/pull/235) — merged; merge commit [`693e6dac8d8cdcda522e05b76be6c6b6b9b84f8d`](https://github.com/mudzy992/help-desk-enterprise/commit/693e6dac8d8cdcda522e05b76be6c6b6b9b84f8d)<br>
**PR CI:** [`51140443049`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51140443049) — success na istom SHA-u<br>
**Perf:** [`51140442953`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51140442953) — success<br>
**Cadence-derived refactor CI:** PR [#236](https://github.com/mudzy992/help-desk-enterprise/pull/236), SHA [`f4998930c65f877f414398c8d45e4b9a349f5eca`](https://github.com/mudzy992/help-desk-enterprise/commit/f4998930c65f877f414398c8d45e4b9a349f5eca), run [`51188133934`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51188133934) — success<br>
**DB migracije:** nema

## Faza 0 — baseline prije koda

Prije implementacije provjeren je postojeći otvoreni PR i najnoviji relevantni CI na SHA-u `f5d01a41f70b903fbb9ec8b8db2449627fce4a97`: PR CI [`51093456319`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51093456319) i Perf smoke [`51093456242`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51093456242) su prošli. CI je uključio backend build/test, stvarni PostgreSQL + Redis integration, Docs guard, frontend, mapirane E2E critical flows i CI gate; opcionalni install-wizard/inventory poslovi su bili preskočeni. Nije pronađen nerazriješen relevantan crveni baseline. Lokalni pre-implementation `health-probes.spec.ts` prošao je **16/16**.

Povijesna W9.1 assertion greška `51050901026` već je ispravljena i zatvorena zelenim retryjem `51056443190`; detalji su u [historiji §2.6](../EXECUTION-PLAN-HISTORY.md#26-faza-0--baseline-prije-w92-nakon-w91) i paketu 496. Ne tretira se kao novi W9.3 kvar.

## Nalaz i kriterij prihvatanja

`evaluateWorkerHeartbeat` je budući timestamp pretvarao u starost nula (`Math.max(0, age)`), pa bi neispravan Redis podatak ili pomak sata mogao prikriti ugašenog radnika kao zdravog sve dok zidni sat ne dostigne timestamp.

W9.3 clock-skew politika je sada brojčano obrazložena: heartbeat writer objavljuje svakih **10.000 ms**, pa je dopušteni budući offset **polovina cadence-a = 5.000 ms**. To dopušta drift kraći od pola write perioda, ali odbija budući signal prije nego što pređe cijeli ciklus pisanja; granica je inkluzivna, a `+1 ms` vraća `fail` bez starosti. Mergeani W9.3 kod limit je izražavao literalnih **5.000 ms**; cadence-derived formula `workerHeartbeatIntervalMilliseconds / 2` zadržava isto ponašanje i testira vezu s writer intervalom. Formula je sada CI-verificirana u PR #236 runu `51188133934` na SHA-u `f4998930c65f877f414398c8d45e4b9a349f5eca`. Operatorski stale prag (30–900 s) ne proširuje future-skew dopuštenje. `resolveWorkerHeartbeatStatus` ima odvojen ugovor i nije dio W9.3 evaluatora. W9.4 threshold wiring je zaseban paket.

## Implementacija

- `evaluateWorkerHeartbeat` sada provjerava sirovu razliku u milisekundama prije nego što starost ograniči na nulu.
- U mergeanom W9.3 kodu limit je bio **5.000 ms**; refactor `workerHeartbeatIntervalMilliseconds / 2` zadržava isti broj. U oba slučaja veći pomak vraća `{ status: 'fail', heartbeatAgeSeconds: null }`; unit test veže izvedeni limit za writer cadence. Aktuelna formula/test veza prošla je PR CI #236 na SHA-u `f4998930c65f877f414398c8d45e4b9a349f5eca`.
- Isti evaluator koriste `/health/worker`, worker health CLI i `OpsHealthService`; dodani testovi provjeravaju i HTTP 503 mapiranje i da ops kartica ne prikazuje budući signal kao `active`.
- Nema promjene Redis ključa/TTL-a, API oblika, DB šeme ili migracije.

## Red/green i lokalni dokaz

- Bazni `health-probes.spec.ts`: **16/16 passed**.
- Novi deterministički regresijski test na starom kodu: **1 failed / 16 passed**; timestamp **5.001 s** u budućnosti bio je vraćen kao `{ status: 'ok', heartbeatAgeSeconds: 0 }`.
- Nakon izmjene `health-probes.spec.ts`: **18/18 passed**; testovi potvrđuju malformed timestamp, nefinite evaluatorski sat, tačno 5 s tolerancije i odbijanje na +1 ms preko granice.
- Dodan je `health.controller.spec.ts` za HTTP 503 i proširen `ops-health.service.spec.ts` za stanje `unknown` umjesto `active`.
- Fokusirani skup (`health-probes`, health controller, ops-health service): **3 suitea / 34 testa passed**. Cijeli health modul: **6 suiteova / 39 testova passed**, **2 integracijska suitea / 6 testova skipped** lokalno jer nema PostgreSQL/Redis okruženja.

## Lokalni gateovi

- `npm run build` (`nest build`) — prošao.
- ESLint izmijenjenih TypeScript fajlova `--max-warnings=0` — prošao, 0 upozorenja.
- `npm run wiring:check` — prošao: **99 controllera / 642 rute**.
- `npm run audit:traceability -- --write` nakon CI acceptancea — prošao: **700/700**, **485 zatvoreno / 215 otvoreno** (P1 53 / P2 113 / P3 49); registry i generisani plan usklađeni, `BA-health-03` zatvoren (W9.3).
- Docs guard i testovi: 32 stranice / 8 prevoda / 10 provjera; docs-content tests **9/9**, traceability tests **24/24**. `git diff --check` — prošao.

## CI acceptance i closeout

- PR CI [`51140443049`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51140443049) je **success** na istom kodnom SHA-u `0e4dffc2ca534d9da14f3682f300089f9aa7ae44`. Backend build/test job `157934628236`, frontend build/test `157934628130`, container/supply-chain `157934628381`, Docs guard `157934629935`, PostgreSQL + Redis integration `157934629823`, mapirani E2E critical flows `157940221025` i CI gate `157953744203` su prošli.
- E2E kritični tokovi su izvršeni kao PR-mapped CI job; nema zasebnog `workflow_dispatch` runa. E2E install wizard, read-only service-form inventory, settings-secret inventory i nepovezani opt-in poslovi bili su `skipped`, ne passed.
- Perf smoke [`51140442953`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51140442953) je **success**; k6 job `157934426429` prošao je query-budget gate (avg **2.690**, **50.797** zahtjeva, p95 **8 ms**, max **60 ms**, prag **3.24**).
- Post-closeout PR-head provjera: CI [`51146879757`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51146879757) i Perf [`51146879750`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51146879750) su **success** na SHA-u `b3f76b3`; PostgreSQL + Redis integracija je prošla, a mapirani E2E critical flows su prošli **28/28**. Opcionalni install-wizard/inventory poslovi bili su `skipped`; nije pokrenut zaseban E2E dispatch.
- PR #235 je mergean u `master` kao `693e6dac8d8cdcda522e05b76be6c6b6b9b84f8d`. Nema DB migracije; merge ne potvrđuje deployment.
- PR #236 uključuje i cadence-derived refactor i W9.4. Prvi CI `51180792513` prošao je backend, PostgreSQL + Redis, container/supply-chain i Docs, ali frontend guard pao je jer setting key nije bio vidljiv kao literal u tekstualnom catalog readeru; popravka je vraćala literal u `setting-keys.ts` i helper ga izvodi iz `settingKeys`. Završni CI [`51188133934`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51188133934) na SHA-u `f4998930c65f877f414398c8d45e4b9a349f5eca` prošao je backend build/test, PG+Redis integration, frontend, Docs, container/supply-chain, CI gate i E2E critical flows (**28/28**); Perf [`51188133890`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51188133890) također je prošao. Backend CI Node assertion i production image runtime assertion potvrdili su `>=22.12.0 <23`. Historical W9.3 runs ostaju dokaz izvornog literala; run `51188133934` potvrđuje aktuelni refactor. U vrijeme ovog pre-merge zapisa PR #236 je bio otvoren; naknadno je mergean kao `aa3197777e3b11a133bf7637715f470e0cfc8623`, a post-merge CI `51280585865` je prošao. Deployment nije potvrđen.

## Razjašnjenje W9.3 future-skew politike

Audit 39 §7 sada veže dozvoljeni offset za writer cadence: polovina 10-sekundnog heartbeat intervala je 5.000 ms. Kod izračunava limit iz `workerHeartbeatIntervalMilliseconds / 2`, a test potvrđuje vezu i inkluzivnu granicu; time buduća promjena cadence-a ne ostavlja neobrazloženu brojčanu konstantu. Numeričko ponašanje ostaje isto. Formula i W9.4 prag wiring su provjereni u PR #236 CI `51188133934` na SHA-u `f499893`; E2E critical flows 28/28 i Perf `51188133890` također su passed. W9.4 closeout i runtime details su u [paketu 499](499-w94-ba-health-04-configured-worker-staleness.md). PR #236 je naknadno mergean kao `aa3197777e3b11a133bf7637715f470e0cfc8623`; post-merge CI `51280585865` je prošao. Deployment nije potvrđen.

## Sljedeći paket

W9.4 — `BA-health-04` (P2) zatvoreno je nakon CI acceptancea u PR #236. Naredni paket u tom closeoutu bio je W9.5 (`BA-health-05`, setup-gate exemption i ponašanje worker probe-a tokom početnog podešavanja/DB outage-a); W9.5–W9.15 su naknadno zatvoreni. Sljedeći nezapočeti paket je W9.16 (`BA-obs-02`, P1); prije implementacije ponoviti Fazu 0 prema [živom handoffu](../EXECUTION-PLAN-REMAINING.md). W9.4 dokaz i preostala deployment ograničenja su u [paketu 499](499-w94-ba-health-04-configured-worker-staleness.md).
