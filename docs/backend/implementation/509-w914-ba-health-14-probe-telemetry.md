# W9.14 — BA-health-14: lokalna telemetrija health probeova

**Paket:** W9.14 — `BA-health-14` (P3)<br>
**Datum implementacije:** 2026-10-29<br>
**Status:** zatvoreno nakon final-head PR #248 CI/PG+Redis/Perf acceptancea, mergea i uspješnog post-merge master CI-ja. Post-merge PostgreSQL + Redis job bio je skipped po push-scopeu; realna integration acceptance je final-head PR job. Nema DB migracije ni potvrđenog produkcijskog deploymenta.<br>
**Prethodni paket:** W9.13 — [minimalni javni worker-health odgovor](508-w913-ba-health-13-minimal-worker-health.md).<br>
**Sljedeći planirani paket:** W9.15 — `BA-obs-01` (P1), prema redoslijedu Vala 9; ovaj closeout ne uključuje njegovu implementaciju.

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
- U trenutku Faze 0 PR-ovi #246 i #247 već su bili mergeani, a W9.14 PR još nije postojao; njihovi CI runovi nisu pripisani W9.14. Implementacija je kasnije objavljena kroz PR #248, a final-head i post-merge acceptance evidentirani su u završnom closeoutu ispod.
- Privremeni ciljani telemetry contract test na arhiviranom pre-change SHA-u pao je očekivano (`TS2307`: nedostaje `health-probe-telemetry` modul); ista provjera na implementaciji prošla je **1/1**. Trajni regressions ostaju u `health-probe-telemetry.spec.ts` i health/controller/cardinality specovima.
- Jedan puni in-band Jest proces završio je V8 heap OOM (`exit 134`), što je ograničenje lokalnog izvršnog okruženja, ne prihvaćeni testni rezultat. Zatim je svih **1.389/1.389** otkrivenih Jest putanja izvršeno tačno jednom u **16 nepreklapajućih serijskih shardova**: **1.225 suiteova / 8.009 testova prošlo**, **164 suitea / 569 testova skipped**. Svih pet suiteova koje cilja `npm run test:wiring` prošlo je u toj punoj shard pokrivenosti; sam zaseban grupisani dispatch ranije je ostao nepotpun zbog istog heap limita. Lokalni skipovi, posebno real-service integration testovi bez PostgreSQL/Redis okruženja, nisu acceptance; stvarni PostgreSQL + Redis acceptance je final-head PR job `160027851414`, naveden u završnom closeoutu ispod.

## Lokalna provjera

- Health + cardinality contract Jest: **10 suiteova prošlo, 82 testa prošla**; **5 integration suiteova / 18 testova skipped** jer lokalni PostgreSQL/Redis acceptance stack nije dostupan.
- Worker CLI + ops-health Jest: **17 suiteova / 196 testova prošlo**; **1 suite / 7 testova skipped**.
- Backend full Jest inventory: **1.389 suite putanja izvršeno tačno jednom kroz 16 serijskih shardova**; **1.225 suiteova / 8.009 testova passed**, **164 suitea / 569 testova skipped**, **0 testnih padova**. Skipped lokalni integration suiteovi nisu acceptance.
- `npm run build` (`nest build`) i puni `npm run lint` (`eslint . --max-warnings=0`) — prošli.
- `npm run metrics:cardinality:check` — prošao: health probe **512/640**, route labels **515/768**, HTTP series **36.864/40.000**, Redis keys **1.754/2.000**; `metrics:cardinality:test` — **3/3 passed**.
- `npm run wiring:check` — **99 controllera / 642 rute**; `npm run wiring:test` — **18/18 passed**.
- Pre-acceptance traceability: `audit:traceability` **700/700**, **495 zatvoreno / 205 otvoreno**; tests **24/24**. Nakon zatvaranja W9.14, generisani plan/registar su **496 zatvoreno / 204 otvoreno**; traceability tests ostaju **24/24**.
- Docs guard — **32 stranice / 8 prevoda / 10 provjera**; docs tests — **9/9 passed**.
- Ostale backend CI kapije lokalno prolaze: CLI safety **17/17**; Prisma validate/generated/offline/ensure-generated testovi **4/4, 3/3, 7/7, 4/4**; dependency smoke **3/3**; integration harness **35/35**; Redis reconnect guard **4/4**; SLA matrica **17 suiteova / 58 testova**.
- `git diff --check` — passed.

Lokalno nema Docker/PostgreSQL/Redis acceptance okruženja, pa lokalni integration skipovi nisu dokaz integracije. W9.14 je zatvoren nakon final-head PR #248 na kodnom SHA `d037cddf9c9f8b051fb1d5eb592978cc86c3571a`: CI run `51764679396` prošao je, uključujući realni PostgreSQL + Redis job `160027851414`, E2E critical flows `160030320118` i CI gate `160038382807`; Perf/k6 run `51764679406` također je prošao. PR #248 je mergean kao `084d1065910cb876f129eaf246886b160120c145`. Post-merge master CI `51768141535` na merge SHA-u prošao je; E2E job `160041892882` i CI gate `160046834836` su zeleni. Post-merge PostgreSQL + Redis job `160038997124` bio je skipped po push-scopeu, pa je stvarni integration acceptance final-head PR job `160027851414`. Nema potvrđenog produkcijskog deploymenta.
