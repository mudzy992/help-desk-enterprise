# W9.3 — BA-health-03: odbacivanje heartbeat-a izvan budućeg clock-skew prozora

**Paket:** W9.3 — `BA-health-03` (P2)<br>
**Status:** implementacija i lokalni gateovi su zeleni; nalaz ostaje otvoren do zelenog PR CI-ja<br>
**Kodni commit / testani SHA:** čeka commit i CI<br>
**PR:** [#235](https://github.com/mudzy992/help-desk-enterprise/pull/235) — postojeći otvoreni Val 9 PR<br>
**PR CI / Perf:** čekaju objavu implementacije<br>
**DB migracije:** nema

## Faza 0 — baseline prije koda

Prije implementacije provjeren je postojeći otvoreni PR i najnoviji relevantni CI na SHA-u `f5d01a41f70b903fbb9ec8b8db2449627fce4a97`: PR CI [`51093456319`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51093456319) i Perf smoke [`51093456242`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51093456242) su prošli. CI je uključio backend build/test, stvarni PostgreSQL + Redis integration, Docs guard, frontend, mapirane E2E critical flows i CI gate; opcionalni install-wizard/inventory poslovi su bili preskočeni. Nije pronađen nerazriješen relevantan crveni baseline. Lokalni pre-implementation `health-probes.spec.ts` prošao je **16/16**.

Povijesna W9.1 assertion greška `51050901026` već je ispravljena i zatvorena zelenim retryjem `51056443190`; detalji su u [historiji §2.6](../EXECUTION-PLAN-HISTORY.md#26-faza-0--baseline-prije-w92-nakon-w91) i paketu 496. Ne tretira se kao novi W9.3 kvar.

## Nalaz i kriterij prihvatanja

`evaluateWorkerHeartbeat` je budući timestamp pretvarao u starost nula (`Math.max(0, age)`), pa bi neispravan Redis podatak ili pomak sata mogao prikriti ugašenog radnika kao zdravog sve dok zidni sat ne dostigne timestamp.

Prihvatanje za W9.3: deterministički sat dokazuje da timestamp **više od 5 sekundi** u budućnosti daje `fail` i nema validnu starost; timestamp tačno na granici dozvoljenog malog clock-skew prozora ostaje prihvatljiv sa starošću nula. Audit 39 §7 traži „mali” prozor, ali ne propisuje broj. Pregledani postojeći precedent `resolveWorkerHeartbeatStatus` odbacuje budući timestamp tek kad premaši stale prag (20 s za njegovog pozivaoca), što je zaštita vezana za staleness, ne mali nezavisni skew. Zato je ovdje odabran eksplicitni fiksni prozor od **5.000 ms**, uz inkluzivnu granicu; veliki ili konfigurabilni stale prag ne može proširiti dopušteni budući pomak. W9.4 pragovi i resolver izvan ovog paketa nisu mijenjani.

## Implementacija

- `evaluateWorkerHeartbeat` sada provjerava sirovu razliku u milisekundama prije nego što starost ograniči na nulu.
- Dozvoljeni budući clock skew je eksplicitno ograničen na **5.000 ms**. Veći budući pomak vraća `{ status: 'fail', heartbeatAgeSeconds: null }`; null sprečava da se nevalidni signal prikaže kao starost nula.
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
- `npm run audit:traceability` — prošao: **700/700**, trenutno **484 zatvoreno / 216 otvoreno**; BA-health-03 ostaje otvoren dok PR CI ne prođe.
- PR CI, stvarni PG/Redis integration, Docs guard, Perf i završni PR status bit će dodani nakon objave.

## Sljedeći paket

Nakon zelenog W9.3 PR CI-ja sljedeći po obaveznom redoslijedu je **W9.4 — `BA-health-04` (P2)**: uskladiti prag zastarjelosti heartbeat-a između `/health/worker` i CLI-ja sa operatorskom konfiguracijom. Još nije započet.
