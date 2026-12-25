# Package closeout — W9.8

**Paket:** W9.8 — API lifecycle readiness pri startupu i gašenju<br>
**Nalaz:** `BA-health-08` (P2) — zatvoren nakon zelenog PR gatea i zelenog post-merge CI retryja<br>
**Kodni commit:** `3706352603cc51ad998159892319cb8770301d3d`<br>
**Finalni testani SHA:** `163a31fe5c106a237e14084260b3434d8284f3e4` (merge commit na `master`)<br>
**CI:** [`51401285263`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51401285263), attempt 2 — **zelen**; attempt 1 imao je E2E/CI-gate pad i ponovljen je nakon trijaže<br>
**DB migracije:** nema

## Nalaz i acceptance

`/health/ready` nije znao da li je Nest API završio pokretanje niti da li je proces započeo gašenje. Time se instanca mogla oglašavati spremnom prije uspješnog `listen()` ili tokom zatvaranja resursa.

Acceptance za `BA-health-08` tražio je lifecycle stanje povezano sa stvarnim bootstrap/shutdown putanjama, 503 readiness dok API nije sigurno u rotaciji, Nest testove za startup/ready/drain i nepromijenjen, nezavisan liveness ugovor. Worker lifecycle mora ostati zaseban Redis ugovor, bez dijeljenja API procesa.

PR [#241](https://github.com/mudzy992/help-desk-enterprise/pull/241) je mergean u `master` kao [`163a31fe5c106a237e14084260b3434d8284f3e4`](https://github.com/mudzy992/help-desk-enterprise/commit/163a31fe5c106a237e14084260b3434d8284f3e4). Njegov PR CI i Perf bili su zeleni. Prvi post-merge CI pokušaj na merge SHA-u pao je samo u E2E critical flows i posljedičnom CI gateu; neposredni uzrok je sada utvrđen kao neuspješno čitanje E2E target attestation iz global setupa prije izvršavanja specova. Isti merge SHA je nakon toga prošao retry E2E i CI gate. Tačan uzrok privremenog nedobijanja HTTP odgovora iz GitHub runnera (npr. deploy/restart naspram putanje mreže) nije moguće dokazati iz dostupnih podataka, pa se ne pripisuje promjeni lifecycle koda niti proglašava definitivno riješenim vanjskim incidentom.

## Implementacija

- Novi `ApiLifecycleService` čuva stanje po API procesu: `starting` → `ready` → `draining`. Bootstrap poziva `markReady()` tek nakon uspješnog `application.listen(port)`; `markReady()` ne može vratiti proces u `ready` nakon početka drain-a.
- Prije `enableShutdownHooks()` API registruje `SIGINT` i `SIGTERM` drain listener-e pomoću `prependOnceListener`. `beginDrain()` se zato izvrši sinhrono prije Nest signal handlera i zatvaranja modula/resursa. `beforeApplicationShutdown()` pokriva i direktni/programatski `app.close()` put.
- `GET /health/ready` dodaje top-level `lifecycle` i `checks.lifecycle`. U `starting` i `draining` vraća `status=fail` / HTTP 503 sa dependency checkovima `not_checked`, bez pokretanja ili čekanja DB/Redis/queue probeova. Samo `ready` pokreće postojeće dependency provjere i zadržava postojeće `ok`/`degraded` ponašanje. Ako drain počne tokom već aktivne probe, lifecycle rezultat ostaje odlučujući i degradirani dependency reason-i se ne prikazuju kao sekundarni uzrok.
- `GET /health` ostaje liveness-only i vraća 200 u startup/drain stanjima. `/health/worker` i workerov Redis heartbeat/lifecycle ugovor nisu mijenjani.
- Nisu mijenjani poslovne rute, Prisma/Redis protokoli, schema, Docker healthcheck, Redis ACL ni deployment konfiguracija. Planirani rolling rollout i njegov ručni pre-drain iz `ops/ws-rolling-deploy.md` ostaju zasebna operativna procedura.

## Direktni testni dokaz

- `backend/src/modules/health/api-lifecycle.service.spec.ts` — početno `starting`, uspješna `ready` tranzicija, late-ready zabrana nakon `draining`, idempotentni shutdown i redoslijed SIGTERM drain listenera prije Nest shutdown listenera.
- `backend/src/modules/health/health.setup-gate.spec.ts` — stvarna Nest HTTP aplikacija potvrđuje `/health/ready` 503 u `starting`, 200 u `ready`, 503 u `draining`, a `/health` ostaje 200. Startup/drain odgovori imaju dependency checks `not_checked` i ne pokreću nove DB/Redis probeove; Nest close put prebaci lifecycle u `draining` prije `httpServer` close događaja.
- `backend/src/modules/health/health-probes.spec.ts` — lifecycle overlay je fatalan, dependency semantika za `ready` ostaje nepromijenjena, a degradirani reason-i se ne iznose kao sekundarni kada je proces već izvan rotacije.
- `backend/src/main-shutdown-hooks.spec.ts` — jedan Nest shutdown-hook poziv; source-order guard provjerava da je drain listener prije Nest hooka i da `markReady()` dolazi nakon uspješnog `listen()`.
- Fokusirani lifecycle/HTTP/shutdown skup: **5 suiteova / 40 testova prošlo**. Dodatni Nest wiring skup: **5 suiteova / 14 testova prošlo**. Testovima se provjerava da starting/draining ne izazivaju DB/Redis probe side-effecte; W9.8 ne dodaje DB write, event, outbox ni migracijski side effect.

## CI i testni dokaz

PR [#241](https://github.com/mudzy992/help-desk-enterprise/pull/241) na SHA-u `1606b6e44e5c08aa3322118bff46857220b6b91b` prošao je [CI `51392950078`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51392950078) i [Perf `51392950022`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51392950022). Nakon mergea, finalni master CI [`51401285263`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51401285263) attempt 2 završio je zeleno na merge SHA-u `163a31fe5c106a237e14084260b3434d8284f3e4`.

### PR CI/Perf na testanom PR SHA-u

- **Backend:** backend build + test `158792313360` passed, uključujući build, lint i puni `npm test -- --ci --coverage=false`.
- **PostgreSQL/Redis integration:** `158792312994` passed. Ovo je stvarni disposable PostgreSQL + Redis CI dokaz; post-merge push run ispod ovaj skupi integration job po workflow pravilu preskače.
- **Frontend:** `158792313054` passed — lint, format, tests, build i bundle/cold-route budget.
- **Docs/container/CI gate:** Docs guard `158792312874`, backend container + supply chain `158792313038` i CI gate `158816566655` passed.
- **E2E/Perf:** mapirani E2E critical flows `158797052077` passed; k6 smoke `158792070526` u Perf runu `51392950022` passed.
- **Skipped jobs/steps:** `E2E install wizard` `158797055077`, read-only service-form inventory `158792316524` i settings-secret inventory `158792317590` nisu manualno dispatchani; AppSetting repair `158792074000` i disable-email job `158792075248` traže svoje eksplicitne dispatch opcije. E2E korak `Wait for the merged revision to be deployed` je preskočen na PR eventu (master-push gate), kao i opt-in test-actor CLI/provisioning koraci. Container koraci za materializaciju i Sigstore attestation su push-only; uslovni zero-high/critical enforcement korak je preskočen jer vulnerability summary nije prijavio nalaz koji bi aktivirao taj korak. Ovi `skipped` rezultati nisu označeni kao `passed`.

### Post-merge master CI na merge SHA-u

Run [`51401285263`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51401285263) je push CI na `master`, `head_sha=163a31fe5c106a237e14084260b3434d8284f3e4`, **finalni `conclusion=success`, attempt 2**:

- **Backend:** build + full Jest `158821196091` passed (attempt 1); final run status je success.
- **PostgreSQL/Redis integration:** job `158821199396` **skipped** jer workflow integration gate na pushu u `master` ne pokreće ovaj job; on se izvršava na kodnim PR-ovima, scheduleu ili eksplicitnom dispatchu. Stvarni integration acceptance za W9.8 je zato PR job `158792312994`, ne post-merge push.
- **Frontend:** `158821196266` passed.
- **Docs:** Docs guard `158821196093` passed.
- **Container/supply chain:** `158821196086` passed, uključujući image build/SBOM/provenance i runtime contract. Conditional `Enforce zero high/critical image vulnerabilities` korak je `skipped` jer je sažetak nalaza bio nula; uslovni fail korak nije bio potreban.
- **E2E attempt 1:** `158825248814` failed prije pokretanja bilo kojeg speca. GitHub check-run sa sažetkom [`158835405596`](https://github.com/mudzy992/help-desk-enterprise/runs/158835405596) bilježi `E2E_TARGET_ATTESTATION_UNAVAILABLE` iz `requireE2ETargetAttestation()` u Playwright `globalSetup` pri pozivu `/health/e2e-target`; helper ima 10-sekundni fetch deadline i maskira izvorni fetch error ovim generičkim kodom. `results.json` ima **0 passed / 0 failed / 0 skipped**. Workflow deploy-wait, preflight i pre-mutation attestation koraci ranije su prošli, ali global setup ponovo dohvaća attestation prije mutacija/testova i taj fetch nije dobio HTTP odgovor. U istom runu probe iz GitHub runnera zabilježio je 9/44 timeouta na `GET https://api.desk.ba101.top/health` tokom četiri epizode od `18:17:42.830Z` do `18:18:37.981Z`; posljednji odgovor nije stigao u 10 s, DNS je dao `77.221.31.136`, a probe se oporavio prije kraja joba. Ovo dokazuje samo problem na tom runner→E2E-target mrežnom putu; ne dokazuje dostupnost korisnicima, niti samo po sebi utvrđuje je li uzrok bio deployment/restart ili mreža.
- **E2E attempt 2:** nakon `gh run rerun 51401285263 --failed`, job `158836198943` prošao je na istom SHA-u: **27 passed, 0 failed, 0 skipped, 1 flaky koji je prošao retry**; check-run summary [`158844262802`](https://github.com/mudzy992/help-desk-enterprise/runs/158844262802) sadrži detalje. Flaky je `22-accessibility.spec.ts:153` (agent/user keyboard shortcut): prvi pokušaj nije završio na očekivanom `/tickets/new`, retry je prošao. Nije bilo neočekivanih/persistent failed specova. Health probe je još zabilježio jedan runner-side `/health` timeout od 10 s; nijedan test nije pao zbog njega.
- **CI gate:** attempt 1 job `158835452727` pao je kao posljedica E2E failurea; retry job `158844338469` passed. Konačni workflow run je zato `success` na attempt 2, a ne zelen u prvom pokušaju.
- **Skipped jobs:** disable-email `158821003890`, AppSetting repair `158821003213`, PostgreSQL + Redis integration `158821199396`, read-only service-form inventory `158821199508`, settings-secret inventory `158821199663` i E2E install wizard `158825253370` traže dispatch/spec/confirmation opcije ili PR/schedule okidač koje ovaj push nije imao. E2E opt-in actor-provisioning CLI koraci su također `skipped` jer provisioning nije uključen. Nisu uračunati kao passed.

**Klasifikacija neuspjelog pokušaja:** neposredni CI kvar je utvrđen kao E2E target-attestation fetch failure prije Playwright testova; korelisani runner health timeouti i uspješan retry na istom merge SHA-u podržavaju privremeni target-reachability problem, ali ne dokazuju tačan underlying deploy/network uzrok. Nema dokaza o lifecycle assertion regresiji: attempt 1 nije izvršio specove, a attempt 2 ih je izvršio i završio bez trajnog pada. Direktni `gh run view ... --log-failed` i Playwright artefakt download vraćali su EOF; dijagnostika je dobijena iz check-run sažetka/annotations, ne iz tih log-download putanja.

Dodatni lokalni dokazi i ograničenja navedeni su u sljedećem odjeljku. Post-merge E2E `Wait for the merged revision to be deployed`/preflight/attestation koraci prošli su na konfigurisanom disposable E2E targetu; to nije potvrda produkcijskog rollouta.

## Registar nalaza

- **Zatvoren:** `BA-health-08` (P2), uz lifecycle/HTTP acceptance, zeleni PR CI/Perf i zeleni post-merge CI retry.
- **Ostaju otvoreni u health auditu:** `BA-health-09` (P2, edge/rate/resource protection), `BA-health-10` (P2, controller/delivery/cancellation/resource-leak integration evidence), `BA-health-11` (P3, `Cache-Control: no-store`), `BA-health-12` (P3, monotonic cache clock/jitter), `BA-health-13` (P3, public worker heartbeat information exposure) i `BA-health-14` (P3, probe telemetry/local error categories).
- **Kontrolni zbir:** **490 zatvorenih / 210 otvorenih / 700 ukupno**; otvoreni severity: **53 P1 / 108 P2 / 49 P3**. Val 9: **9/71 zatvoreno**, **62 otvorena** (12 P1 / 32 P2 / 18 P3). Brojevi su traceability-generated i ne mijenjaju se mergeom.

## Migracija, rollout i rollback

Nema schema promjene ni DB migracije, pa nema manual apply koraka, migracijskog backfilla ni DB rollbacka. Nisu potrebne izmjene klijentskih requesta. Orchestrator/readiness potrošači trebaju tumačiti 503 u `starting` i `draining` kao „ne usmjeravaj promet”; `/health` ostaje 200 liveness signal. Planirani rolling deploy i postojeći ručni pre-drain iz `ops/ws-rolling-deploy.md` ostaju nepromijenjeni.

Rollback je običan revert/ponovna isporuka prethodnog backend artefakta; nema podataka koje treba vratiti. Ovaj CI dokaz potvrđuje merge SHA u disposable E2E target gateu, ne potvrđuje produkcijsku isporuku niti je agent radio deployment.

## Lokalna provjera i ograničenja

- Iz `backend`: `npm run build` — passed.
- `npm run lint` (full ESLint sa `--max-warnings=0`) i ciljano ESLint za izmijenjene bootstrap/health fajlove — passed, bez upozorenja.
- Fokusirani API lifecycle/HTTP/shutdown testovi — **5 suites / 40 tests passed**.
- `npm run test:wiring -- --runInBand` — **5 suites / 14 tests passed**; `npm run wiring:check` — **99 controllers / 642 routes**.
- `npm run audit:traceability -- --write && npm run audit:traceability:test` — **700/700** nalaza usklađeno, **490 zatvoreno / 210 otvoreno**, traceability tests **24/24**.
- Docs guard `node scripts/check-docs-content.mjs` — **32 pages / 8 translations / 10 checks**; `node --test scripts/check-docs-content.test.mjs` — **9/9**.
- `git diff --check` — passed.
- Lokalni puni `npm test -- --runInBand` nije završen: dva pokušaja završila su Node heap OOM-om prije Jest summaryja (podrazumijevani heap nakon približno 183 s; `NODE_OPTIONS=--max-old-space-size=3072` nakon približno 430 s). Zato se lokalni full-suite pass **ne tvrdi**; puni backend Jest je prošao u PR CI jobu `158792313360` i post-merge jobu `158821196091`.
- Lokalni PostgreSQL/Redis integration nije pokrenut za W9.8; lifecycle izmjena ne mijenja DB/Redis protokol. Disposable stvarni PG+Redis suite prošao je na PR CI-ju (`158792312994`), dok je post-merge integration job namjerno `skipped` zbog push-event pravila.
- E2E master run je potvrdio deploy-wait/attestation za konfigurisan test target; nema potvrđenog produkcijskog deploya, LB propagation perioda ni rollout incident-history dokaza.

## Sljedeći paket

**Naredni paket u trenutku W9.8 closeouta:** W9.9 — `BA-health-09` (P2), rubna zaštita anonimnih health ruta, rate limiting i čvrst HTTP resource budget; W9.9 nije započet dok je W9.8 post-merge gate bio crven, a nakon trijaže isti merge SHA prošao je E2E retry i CI gate. W9.9 i W9.10 su naknadno zatvoreni u paketima [504](504-w99-ba-health-09-anonymous-health-ingress-budget.md) i [505](505-w910-ba-health-10-controller-delivery-resource-leaks.md). W9.11–W9.15 su kasnije zatvoreni; sljedeći nezapočeti paket je W9.16 (`BA-obs-02`, P1). Prije implementacije ponoviti Fazu 0 prema [živom handoffu](../EXECUTION-PLAN-REMAINING.md).
