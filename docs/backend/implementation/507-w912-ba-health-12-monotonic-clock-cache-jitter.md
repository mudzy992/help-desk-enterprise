# W9.12 — BA-health-12: monotonic cache clock i ograničeni jitter replika

**Paket:** W9.12 — `BA-health-12` (P3)<br>
**Datum:** 2026-10-29<br>
**Status:** implementacija i lokalni acceptance su završeni; PR CI/Perf/merge acceptance još nije izvršen. Nalaz ostaje otvoren. Nema DB migracije ni potvrđenog produkcijskog deploymenta.<br>
**Nalaz:** `CachedProbe` koristi zidni sat; vraćanje sata unazad može produžiti predmemoriju, a replike bez jittera mogu sinhronizovano opterećivati DB/Redis.<br>
**Prethodni paket:** W9.11 (`BA-health-11`) zatvoren je u PR #244; detalji u [paketu 506](506-w911-ba-health-11-health-cache-control.md).<br>
**Sljedeći paket nakon prihvatanja:** W9.13 — `BA-health-13` (P3), minimalni worker-health odgovor bez tačne starosti signala.

## Promjena

`CachedProbe` sada računa proteklo vrijeme preko `performance.now()` iz `node:perf_hooks`, a ne `Date.now()`. Wall-clock korekcija zato ne može napraviti negativno proteklo vrijeme i produžiti validity prozor. Izvor sata ostaje injektibilan za determinističke testove.

Svako novo cache punjenje uzorkuje zaseban RNG i primjenjuje downward-only jitter od **0–10% osnovnog TTL-a**. Uz readiness nominalu od 5.000 ms, individualni replica TTL ostaje u zatvorenom rasponu **4.500–5.000 ms**. Jitter disperzira obnovu između procesa, ali ne povećava maksimalno trajanje zastarjelog health rezultata iznad postojećih 5.000 ms. RNG je injektibilan za testove; njegov uzorak je ograničen na `[0,1]`, a ne-finite test uzorak sigurno pada na nulti jitter.

Existing single-flight lifecycle, cacheiranje dovršenog Promise-a (uključujući rejected Promise), probe work, endpoint payload/status, readiness TTL maksimum i worker heartbeat wall-clock timestamp semantics nisu mijenjani. Nema nove zavisnosti, migracije ni HTTP/API contract promjene.

## Red/green regresijski dokaz

- Novi wall-clock rollback test dodan je prije promjene. Na starom `Date.now()` defaultu padao je: nakon simuliranog pomaka zida sata unazad, probe se nije obnovio na monotonic TTL granici od 5.000 ms i vratio je stari rezultat umjesto drugog.
- Nakon izmjene, `npx jest --runInBand --runTestsByPath src/modules/health/health-probes.spec.ts --coverage=false` — **1 suite / 22 testa passed**.
- Deterministički replica jitter test pokreće tri cache instance u isto vrijeme, sa RNG uzorcima `0`, `0.5` i `1`. Nijedan se ne obnovi prije 4.500 ms; refreshevi se razdvoje na 4.500 ms, 4.750 ms i 5.000 ms; nijedan ne prelazi nominalni TTL.
- Cijeli health modul: `npx jest --runInBand src/modules/health --coverage=false` — **8 suiteova passed / 63 testa passed; 5 real-service suiteova / 18 testova skipped** jer lokalni DB/Redis integration env nije dostupan. Skipped integration testovi nisu acceptance; W9.12 ne mijenja DB/Redis capability ni integration contract.

## Lokalne kapije

- `npm run build` — prošao (`nest build`; generated Prisma je već bio kompletan).
- Targeted ESLint nad `health-probes.ts` i `health-probes.spec.ts` sa `--max-warnings=0` — prošao.
- `npm run wiring:check` — prošao: **99 controllera / 642 rute**.
- `npm run audit:traceability` — **700/700**, **493 zatvoreno / 207 otvoreno**, registar usklađen. `npm run audit:traceability:test` — **24/24 passed**.
- Docs guard — **32 stranice / 8 prevoda / 10 provjera** passed; docs guard test — **9/9 passed**.
- `git diff --check` — passed.

## Granice acceptancea i handoff

Novi testovi su deterministični i ne koriste DB, Redis, mrežu niti wall-clock sleep. Lokalni DB/Redis `skipped` suiteovi nisu W9.12 acceptance. PR CI, final-head Perf/k6, merge i post-merge CI nisu izvršeni za ovaj W9.12 diff; prema W9.0 pravilima `BA-health-12` ostaje **otvoren** dok se ti paketni gateovi ne evidentiraju. Nema tvrdnje o produkcijskom deploymentu.

Sljedeći aktivni korak: PR-head CI/Perf acceptance za W9.12, zatim merge/post-merge closeout; nakon prihvatanja prelazi se na W9.13.
