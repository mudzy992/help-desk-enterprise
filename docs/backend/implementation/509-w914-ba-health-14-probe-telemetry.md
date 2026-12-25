# W9.14 — BA-health-14: lokalna telemetrija health probeova

**Paket:** W9.14 — `BA-health-14` (P3)<br>
**Datum implementacije:** 2026-10-29<br>
**Status:** lokalna implementacija i provjere prolaze; nalaz ostaje otvoren dok final-head PR CI i merge acceptance ne budu potvrđeni. Nema DB migracije ni potvrđenog produkcijskog deploymenta.<br>
**Prethodni paket:** W9.13 — [minimalni javni worker-health odgovor](508-w913-ba-health-13-minimal-worker-health.md).<br>
**Sljedeći aktivni paket:** nije određen dok W9.14 ne prođe CI/merge acceptance.

## Opseg i ugovor

Dodana je procesno-lokalna `HealthProbeTelemetry` komponenta povezana sa readiness i worker probeovima. Ona vodi ograničene brojače i histogram trajanja te emituje sanitizovane lokalne logove za:

- rezultat probea (`success`, `failure`, `skipped`) i zatvorenu kategoriju greške;
- trajanje probea kroz 10 kumulativnih konačnih bucket-a i `+Inf`, uz `sum` i `count`; trajanje je brojčano opažanje, nikad oznaka;
- cache `hit`, `miss`, `in_flight` i `stale_success`, s agregiranim lokalnim zapisom po cacheu;
- timeout/cancellation zahtjeve, trenutno `in_flight` i `abandoned` stanje te potvrdu kada napušteni rad konačno završi;
- readiness status/lifecycle/reason promjene bez ponavljanja nepromijenjenog stanja;
- worker heartbeat kategorije `missing`, `stale`, `future`, `malformed` i `redis_unavailable`, bez heartbeat vrijednosti ili tačne starosti.

Oznake se normalizuju na centralne finite enum liste. Timeout klasifikator prepoznaje samo ograničeni skup timeout/cancellation tipova i kodova; raw exception, poruka, URL, host, tajna, timestamp i Redis/heartbeat vrijednosti se ne šalju u telemetriju. Cache hitovi se agregiraju, a ne loguju pojedinačno.

Javni health ugovor nije proširen ni izmijenjen. Posebno, `/health/worker` ostaje `{ status: 'ok' }` ili HTTP 503 `{ status: 'fail', reason }` s postojećim kategorijama `heartbeat_missing`, `heartbeat_invalid`, `heartbeat_stale` i `redis_unavailable`; interna telemetry kategorija ne ulazi u HTTP odgovor. Readiness response shape, statusi i lifecycle polja ostaju postojeći.

## Promjene koda i regresijski pokrivač

- `health-probe-telemetry.ts` — bounded process-local rezultati, histogrami, cache agregati, lifecycle/cancellation brojila i sanitizovani logger.
- `health-probes.ts` — bounded klasifikacija, trajanje i outcome readiness probeova, timeout observer, cache događaji i heartbeat telemetry mapiranje. Deadline se prvo klasifikuje kao timeout pa abort listeneri ne mogu preimenovati timeout u generički cancellation.
- `health.controller.ts` — wiring readiness transitiona, adapter stanja i worker-heartbeat telemetrije; HTTP response nije mijenjan.
- `health.module.ts` — registruje procesni telemetry provider za interni DI; ne dodaje HTTP rutu.
- `metric-cardinality.contract.ts` i checker — centralne finite dimenzije i testirani procesni limit.
- Specovi pokrivaju kategorije grešaka, histogram bucket granice, redakciju, unknown-label fallback, timeout uz abort-aware i napušten rad, heartbeat missing/stale/future/malformed/Redis kategorije, cache hit/miss/in-flight/stale-success, lifecycle transition i nepromijenjeni readiness response shape.

Procjena health telemetry serija je **512 / 640**. Ostale cardinality provjere ostaju: route labels **515 / 768**, HTTP series **36.864 / 40.000** i Redis keys **1.754 / 2.000**.

## Faza 0 i red/green dokaz

- Osnovna grana prije PR-a je `master` na `3f3ec3a00f2306f162ba3ce15b862af97e3da257`; dostupan CI run `51746500559` završio je uspješno na tom SHA-u. To je samo pre-change baseline, ne W9.14 acceptance.
- Ranije povezana grana je sadržavala već mergeane PR-ove #246 i #247; GitHub nema otvoren W9.14 PR. Stoga se ovaj paket mora objaviti kao novi commit/PR sa trenutne radne grane, a stari CI se ne smije pripisati W9.14.
- Privremeni ciljani telemetry contract test na arhiviranom pre-change SHA-u pao je očekivano (`TS2307`: nedostaje `health-probe-telemetry` modul); ista provjera na implementaciji prošla je **1/1**. Trajni regressions ostaju u `health-probe-telemetry.spec.ts` i health/controller/cardinality specovima.
- Jedan puni in-band Jest proces završio je V8 heap OOM (`exit 134`), što je ograničenje lokalnog izvršnog okruženja, ne prihvaćeni testni rezultat. Zatim je svih **1.389/1.389** otkrivenih Jest putanja izvršeno tačno jednom u **16 nepreklapajućih serijskih shardova**: **1.225 suiteova / 8.009 testova prošlo**, **164 suitea / 569 testova skipped**. Svih pet suiteova koje cilja `npm run test:wiring` prošlo je u toj punoj shard pokrivenosti; sam zaseban grupisani dispatch ranije je ostao nepotpun zbog istog heap limita. Lokalni skipovi, posebno real-service integration testovi bez PostgreSQL/Redis okruženja, nisu acceptance; PR CI mora potvrditi odgovarajuće integration gateove.

## Lokalna provjera

- Health + cardinality contract Jest: **10 suiteova prošlo, 82 testa prošla**; **5 integration suiteova / 18 testova skipped** jer lokalni PostgreSQL/Redis acceptance stack nije dostupan.
- Worker CLI + ops-health Jest: **17 suiteova / 196 testova prošlo**; **1 suite / 7 testova skipped**.
- Backend full Jest inventory: **1.389 suite putanja izvršeno tačno jednom kroz 16 serijskih shardova**; **1.225 suiteova / 8.009 testova passed**, **164 suitea / 569 testova skipped**, **0 testnih padova**. Skipped lokalni integration suiteovi nisu acceptance.
- `npm run build` (`nest build`) i puni `npm run lint` (`eslint . --max-warnings=0`) — prošli.
- `npm run metrics:cardinality:check` — prošao: health probe **512/640**, route labels **515/768**, HTTP series **36.864/40.000**, Redis keys **1.754/2.000**; `metrics:cardinality:test` — **3/3 passed**.
- `npm run wiring:check` — **99 controllera / 642 rute**; `npm run wiring:test` — **18/18 passed**.
- Traceability: `audit:traceability` **700/700**, **495 zatvoreno / 205 otvoreno**; tests **24/24**. W9.14 ostaje otvoren do acceptancea pa generisani status i zbir ostaju nepromijenjeni.
- Docs guard — **32 stranice / 8 prevoda / 10 provjera**; docs tests — **9/9 passed**.
- Ostale backend CI kapije lokalno prolaze: CLI safety **17/17**; Prisma validate/generated/offline/ensure-generated testovi **4/4, 3/3, 7/7, 4/4**; dependency smoke **3/3**; integration harness **35/35**; Redis reconnect guard **4/4**; SLA matrica **17 suiteova / 58 testova**.
- `git diff --check` — passed.

Lokalno nema Docker/PostgreSQL/Redis acceptance okruženja, pa lokalni integration skipovi nisu dokaz integracije. Final-head PR CI (uključujući PostgreSQL + Redis, E2E critical flows, Perf smoke i CI gate), merge i post-merge master acceptance još nisu potvrđeni. Ovo nije produkcijski deployment.
