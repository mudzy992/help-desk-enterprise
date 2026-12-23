# W9.8 — BA-health-08: API lifecycle readiness pri startupu i gašenju

**Paket:** W9.8 — `BA-health-08` (P2)<br>
**Status:** implementirano; PR CI zelen, `BA-health-08` zatvoren; PR #241 ostaje otvoren (nije mergean)<br>
**Kod:** API backend; worker lifecycle nije mijenjan<br>
**DB migracije:** nema

## Nalaz i acceptance

API `/health/ready` nije znao da li je Nest aplikacija završila pokretanje niti da li je proces počeo gašenje. Posljedica je bila da readiness može ostati zelen dok instanca još ne može sigurno primati promet ili dok se zatvaraju njeni resursi.

Acceptance traži lifecycle stanje povezano sa stvarnim API bootstrap/shutdown putanjama, Nest testove koji provjeravaju spremnost i pražnjenje, te nepromijenjen odvojeni liveness ugovor. Postojeći worker lifecycle je pregledan i ostaje zaseban Redis ugovor (`starting`/`ready`/`degraded`/`draining`); W9.8 ne spaja ta dva procesa niti dodaje Redis stanje za API.

## Implementacija

- Novi `ApiLifecycleService` drži per-process stanje `starting` → `ready` → `draining`. `markReady()` se poziva tek nakon što `application.listen(port)` uspješno završi, a ne može ponovo podići stanje nakon početka drain-a.
- API registruje `SIGINT` i `SIGTERM` listener-e pomoću `prependOnceListener` **prije** `enableShutdownHooks()`. `beginDrain()` je sinhronizovan prije nego što Nest signal handler počne zatvarati module i resurse. `beforeApplicationShutdown()` pokriva i direktni `app.close()` put.
- `GET /health/ready` dodaje top-level `lifecycle` i `checks.lifecycle`. `starting` i `draining` su fatalni (`status=fail`, HTTP 503) i kratko se vraćaju sa dependency checkovima `not_checked`, bez čekanja na DB/Redis/queue probe koji se možda gasi; samo `ready` pokreće probeove i može zadržati postojeći `ok`/`degraded` rezultat. Degraded reason-i se uklanjaju ako lifecycle pređe u drain tokom već aktivne probe.
- `GET /health` ostaje čisti liveness signal i vraća 200 u startup/drain stanjima. `/health/worker` i Redis worker heartbeat ugovor nisu mijenjani.
- Nisu mijenjani Docker healthcheck, Redis ACL, konfiguracija deploymenta ni poslovne rute; ručni pre-drain iz `ops/ws-rolling-deploy.md` ostaje važeći za unaprijed planiran rolling rollout.

## Direktni testni dokaz

- `src/modules/health/api-lifecycle.service.spec.ts`: početno stanje, ready tranzicija, zabrana late-ready nakon drain-a, idempotentni shutdown i redoslijed SIGTERM drain listener-a prije Nest listener-a.
- `src/modules/health/health.setup-gate.spec.ts`: stvarna Nest HTTP aplikacija potvrđuje 503 dok je `starting`, 200 u `ready`, 503 u `draining`, dok `/health` ostaje 200; startup/drain odgovori nose `not_checked` dependency checkove i ne pokreću nove DB/Redis probeove. Dodatni test potvrđuje da Nest close lifecycle prebaci stanje u `draining` prije `httpServer` close događaja.
- `src/modules/health/health-probes.spec.ts`: lifecycle overlay je fatalan, dependency semantika za `ready` ostaje nepromijenjena, a degradirani razlozi se ne prikazuju kao sekundarni dok je instanca već izvan rotacije.
- `src/main-shutdown-hooks.spec.ts`: tačno jedan Nest shutdown-hook poziv; source-order guard dokazuje da se drain listener registruje prije Nest hooka i da `markReady()` slijedi uspješan `listen()`.
- Fokusirani paketni skup: **5 suiteova / 40 testova passed**; Nest module/wiring skup: **5 suiteova / 14 testova passed**.

## Lokalna provjera i ograničenja

- `npm run build` (`nest build`) — prošao.
- `npm run lint` (full backend ESLint, `--max-warnings=0`) i ciljani ESLint za izmijenjene bootstrap/health fajlove — prošli bez upozorenja.
- `npm run wiring:check` — **99 controllera / 642 rute**; health API route/wiring nije promijenjen.
- `npm run test:wiring -- --runInBand` — **5 suiteova / 14 testova passed**, uključujući AppModule i WorkerModule.
- `npm run audit:traceability`: **700/700**, nakon W9.8 **490 zatvoreno / 210 otvoreno** (53 P1 / 108 P2 / 49 P3); `audit:traceability:test` **24/24**.
- Docs guard **32 stranice / 8 prevoda / 10 provjera**, docs guard testovi **9/9**, te `git diff --check` — prošli.
- Puni `npm test -- --runInBand` nije lokalno dovršen: oba pokušaja završila su Node heap OOM prije Jest summary-ja (prvi na podrazumijevanom heapu nakon ~183 s; retry sa `NODE_OPTIONS=--max-old-space-size=3072` nakon ~430 s). Lokalni full-suite prolaz se zato ne tvrdi; GitHub CI backend job `158764109040` na implementacijskom SHA-u prošao je puni `npm test -- --ci --coverage=false`.
- DB/Redis integration nije potrebna za ovaj nalaz: nema promjene dependency probeova, Redis protokola ni sheme. Sandbox nema produkcijski deployment; dokaz pokriva Nest signal redoslijed i lokalni HTTP lifecycle, ne stvarni LB propagation period.

## CI i status

PR [#241](https://github.com/mudzy992/help-desk-enterprise/pull/241) na implementacijskom SHA-u `3706352603cc51ad998159892319cb8770301d3d` prošao je [CI run `51384799062`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51384799062) i [Perf run `51384799004`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51384799004). CI detalji: backend build + full Jest job `158764109040` **passed**; PostgreSQL + Redis integration job `158764109028` **passed** (33m54s); backend container/supply chain `158764108977`, frontend `158764109035`, Docs guard `158764109009`, E2E critical flows `158770431661`, CI gate `158789113107` i k6 smoke `158763642005` **passed**. E2E install wizard, read-only service-form inventory i settings-secret inventory bili su `skipped` po change-scopeu. PR je otvoren i čeka review/merge; `BA-health-08` je zatvoren tek nakon zelenog CI-ja. Nema produkcijskog deploymenta potvrđenog ovim dokazom.

W9.7 (`BA-health-07`) je prethodno zatvoren na PR CI `51358424394` attempt 2; PR #240 je mergean kao `b283a1b9962ec4dae32a2c133253f747ec9685dc`. Njegov [paket 502](502-w97-ba-health-07-redis-capability-matrix.md) ostaje historijski pre-merge snapshot i namjerno nije izmijenjen.

**Sljedeći paket:** W9.9 — `BA-health-09` (P2), anonimne health rute: rubna zaštita, rate limit i čvrst HTTP resource budget. W9.8 CI gate je zelen; W9.9 nije započet u ovom paketu.
