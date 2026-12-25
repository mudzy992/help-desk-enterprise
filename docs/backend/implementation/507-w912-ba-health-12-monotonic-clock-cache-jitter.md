# W9.12 — BA-health-12: monotonic cache clock i ograničeni jitter replika

**Paket:** W9.12 — `BA-health-12` (P3)<br>
**Datum implementacije:** 2026-10-29<br>
**Status:** zatvoreno nakon zelenog PR CI-ja, Perf/k6, mergea i post-merge CI-ja. Nema DB migracije. Korisnik je potvrdio uspješan W9.12 produkcijski redeploy; prema potvrdi, post-merge E2E provjerava ciljni commit SHA i čeka deployment koji mu odgovara. Ova potvrda se ne odnosi na kasnije izmjene integrisane sa mastera.<br>
**Nalaz:** `CachedProbe` koristi zidni sat; vraćanje sata unazad može produžiti predmemoriju, a replike bez jittera mogu sinhronizovano opterećivati DB/Redis.<br>
**Prethodni paket:** W9.11 (`BA-health-11`) zatvoren je u PR #244; detalji u [paketu 506](506-w911-ba-health-11-health-cache-control.md).<br>
**Sljedeći paket:** W9.13 — `BA-health-13` (P3), minimalni worker-health odgovor bez tačne starosti signala.

## Promjena

`CachedProbe` sada računa proteklo vrijeme preko `performance.now()` iz `node:perf_hooks`, a ne `Date.now()`. Wall-clock korekcija zato ne može napraviti negativno proteklo vrijeme i produžiti validity prozor. Izvor sata ostaje injektibilan za determinističke testove.

Svako novo cache punjenje uzorkuje zaseban RNG i primjenjuje downward-only jitter od **0–10% osnovnog TTL-a**. Uz readiness nominalu od 5.000 ms, individualni replica TTL ostaje u zatvorenom rasponu **4.500–5.000 ms**. Jitter disperzira obnovu između procesa, ali ne povećava maksimalno trajanje zastarjelog health rezultata iznad postojećih 5.000 ms. RNG je injektibilan za testove; njegov uzorak je ograničen na `[0,1]`, a ne-finite test uzorak sigurno pada na nulti jitter.

Postojeći single-flight lifecycle, cacheiranje dovršenog Promise-a (uključujući rejected Promise), probe work, endpoint payload/status, readiness TTL maksimum i worker heartbeat wall-clock timestamp semantics nisu mijenjani. Nema nove zavisnosti, migracije ni HTTP/API contract promjene.

## Red/green regresijski dokaz

- Novi wall-clock rollback test dodan je prije promjene. Na starom `Date.now()` defaultu padao je: nakon simuliranog pomaka zida sata unazad, probe se nije obnovio na monotonic TTL granici od 5.000 ms i vratio je stari rezultat umjesto drugog.
- Nakon izmjene, `npx jest --runInBand --runTestsByPath src/modules/health/health-probes.spec.ts --coverage=false` — **1 suite / 22 testa passed**.
- Deterministički replica jitter test pokreće tri cache instance u isto vrijeme, sa RNG uzorcima `0`, `0.5` i `1`. Nijedan se ne obnovi prije 4.500 ms; refreshevi se razdvoje na 4.500 ms, 4.750 ms i 5.000 ms; nijedan ne prelazi nominalni TTL.
- Cijeli health modul: `npx jest --runInBand src/modules/health --coverage=false` — **8 suiteova passed / 63 testa passed; 5 real-service suiteova / 18 testova skipped** jer lokalni DB/Redis integration env nije dostupan. Skipped integration testovi nisu acceptance; W9.12 ne mijenja DB/Redis capability ni integration contract.

## Lokalne kapije

- `npm run build` — prošao (`nest build`; generated Prisma je već bio kompletan).
- Targeted ESLint nad `health-probes.ts` i `health-probes.spec.ts` sa `--max-warnings=0` — prošao.
- `npm run wiring:check` — prošao: **99 controllera / 642 rute**.
- Nakon closeouta, `npm run audit:traceability` — **700/700**, **494 zatvoreno / 206 otvoreno**, registar usklađen. `npm run audit:traceability:test` — **24/24 passed**.
- Docs guard — **32 stranice / 8 prevoda / 10 provjera** passed; docs guard test — **9/9 passed**.
- `git diff --check` — passed.

## PR CI, Perf, merge i post-merge acceptance

- PR [#245](https://github.com/mudzy992/help-desk-enterprise/pull/245), finalni kodni head `06d072e1eae6c9514245278403e595e5e8b36bd4`, prošao je CI [`51621368357`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51621368357): backend build/test, PostgreSQL + Redis integration job `159558079198` (**success**, 33m34s), container/supply-chain, frontend, Docs guard, E2E critical flows job `159561821681` (**28/28; 0 failed, 0 flaky, 0 skipped**) i CI gate `159576817864` prošli su. E2E watchdog je zabilježio jedan 10-sekundni `/health` timeout sa runner putanje koji se oporavio; nijedan test nije pao niti bio flaky.
- Perf smoke [`51621368289`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51621368289), k6 job `159557758268`, prošao je pragove.
- PR #245 je mergean u `master` kao [`c5d8cf293954bba9e30a9b759dc62f6302d87431`](https://github.com/mudzy992/help-desk-enterprise/commit/c5d8cf293954bba9e30a9b759dc62f6302d87431).
- Post-merge master CI [`51627174804`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51627174804) na merge SHA-u je **success**: backend build/test `159577435501`, container/supply-chain `159577435507`, frontend `159577435510`, Docs guard `159577435612`, E2E critical flows `159581138579` (**28/28; 0 failed, 0 flaky, 0 skipped**) i CI gate `159587314493` passed. PostgreSQL + Redis job `159577438034` bio je `skipped` po push-scope pravilu; stvarni integration acceptance je PR CI job naveden iznad.

Nema DB migracije. Potvrda produkcijskog redeploya odnosi se na W9.12 merge; ne potvrđuje deployment master izmjena koje su integrisane kasnije.

## Završni status

`BA-health-12` je zatvoren nakon paketnih CI/Perf/merge/post-merge gateova. Novi testovi su deterministični i ne koriste DB, Redis, mrežu niti wall-clock sleep; lokalni DB/Redis `skipped` suiteovi nisu uračunati kao acceptance. U trenutku ovog closeouta sljedeći paket bio je W9.13 (`BA-health-13`); W9.13–W9.15 su kasnije zatvoreni. Sljedeći nezapočeti paket je W9.16 (`BA-obs-02`, P1); prije implementacije ponoviti Fazu 0 prema [živom handoffu W9](../EXECUTION-PLAN-REMAINING.md).
