# W1.14 — `BA-xcut-19`: centralni globalni HTTP policy wiring

**Datum:** 2026-10-29  
**Val:** 1, Faza 4 — ostatak Vala 1  
**Nalaz:** `BA-xcut-19` (P2) — „Globalni guard/filter/interceptor wiring zavisi od feature modula bez centralnog manifest testa”

## 1. Nalaz

Globalni `APP_GUARD`, `APP_INTERCEPTOR` i `APP_FILTER` bili su registrovani u tri nepovezana feature modula: `InstallModule`, `AuthorizationModule` i `ObservabilityModule`. Koji globalni HTTP policy API dobije zavisilo je od importa feature modula, a route/root manifest nije pokazivao vlasništvo, implementacijsku klasu, redoslijed niti duple registracije. Raniji safety-net route manifest je zato ostao koristan inventar, ali nije bio dovoljan dokaz za zatvaranje ovog nalaza.

## 2. Popravka

Novi `backend/src/common/global-http-policy/global-http-policy.module.ts` je jedino mjesto koje registruje globalne enhancere. `AppModule` ga importuje; `WorkerModule` ga ne importuje.

| Red | Token | Implementacija | Vezivanje |
|---:|---|---|---|
| 1 | `APP_GUARD` | `InstallSetupGuard` | `useExisting` |
| 2 | `APP_INTERCEPTOR` | `AdminReadOnlyInterceptor` | `useExisting` |
| 3 | `APP_FILTER` | `HttpRequestExceptionFilter` | `useExisting` |

Manifest je izvor stvarnih provider bindinga. Startup validator odbija missing/extra, dupli, preuređeni ili pogrešno vezani provider. Statički AST gate dodatno zahtijeva tačno ovaj centralni owner i odbija svaki APP token import/registration iz feature modula. Izmijenjeni provider snapshot je schema version 3 i uključuje vlasnika, implementaciju i redoslijed.

Implementacijske klase nisu mijenjale HTTP odluke. Global modul sada instancira guard/interceptor/filter jednom, a APP tokene veže na te instance. `InstallModule` izvozi `InstallSetupService`; `AuthorizationModule` izvozi zavisnosti read-only interceptora. `ObservabilityModule` više ne registruje globalni filter. Nema promjene route auth/scoping klasifikacije, `APP_PIPE`, middleware-a, DB/Redis ponašanja ili worker lifecyclea.

## 3. Dokaz

### Pozitivni i negativni testovi

`backend/src/common/global-http-policy/global-http-policy.module.spec.ts` provjerava stvarni Nest module metadata niz, exact token → implementation mapping, `useExisting`, registracijski redoslijed, eksplicitne DI exporte i da feature moduli više ne registruju vlastite enhancere. Negativni slučajevi pokrivaju dupli token, nedostajući token, promjenu redoslijeda i pogrešnu guard implementaciju.

`backend/scripts/check-backend-wiring.test.mjs` pokriva parser/ownership gate, uključujući pokušaj registracije iz feature modula i uključivanje HTTP policy modula u worker root. `wiring:check` je sada dio istog generated wiring manifesta, pa stale/missing centralni ugovor pada prije builda.

### Lokalni rezultat

- `npm run build` (`nest build`): **prošao**.
- `npm run wiring:check`: **prošao** — 99 controller fajlova, 641 ruta, `globalHttp=3 (GlobalHttpPolicyModule)`.
- `npm run wiring:test`: **13/13** prošlo.
- `npm run test:wiring`: **5 suite / 13 testa** prošlo, uključujući API i worker graph compile.
- `npm run audit:traceability`: **700/700**, 475 zatvoreno / 225 otvoreno (P1 54, P2 118, P3 53 otvorenih); registar usklađen.
- Guard/interceptor/filter i module metadata suiteovi: **6 suite / 22 testa** prošlo.
- ESLint nad izmijenjenim fajlovima sa `--max-warnings=0`: **0 warninga**.
- Puni `eslint --max-warnings=0` trenutno pada na **13 postojećih warninga** u nepovezanim suiteovima (`single-policy-guard.spec.ts`, `problem-owner-eligibility.spec.ts`, `settings-concurrency.spec.ts`, `sla-scan-failure-quarantine.spec.ts` i `load-ticket-history`); nisu mijenjani zbog single-finding scopea.
- Nema DB/Redis promjene ni migracije; integration test nije primjenjiv na ovu DI/AST temu.
- Full E2E nije pokretan; prema planu ostaje gate na kraju vala.

## 4. CI, PR i closeout

- PR [#207](https://github.com/mudzy992/help-desk-enterprise/pull/207) je **merged** u `master` kroz merge commit [`469b55d41d0a9a79f87ba9965394a3e0607bc833`](https://github.com/mudzy992/help-desk-enterprise/commit/469b55d41d0a9a79f87ba9965394a3e0607bc833).
- Pre-merge CI run [49389556114](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49389556114) je prošao nakon rerun-a neuspjelih jobova: backend build/test, frontend build/test, PostgreSQL + Redis integration, container/supply-chain, docs guard i CI gate su zeleni; mapirani critical-flow E2E subset je prošao. Prvi pokušaj je pao na jednoj realtime assertion provjeri; dijagnostika je zabilježila i jedan oporavljeni `/health` probe timeout, bez dokaza da je taj timeout uzrokovao assertion pad.
- Perf smoke run [49389556223](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49389556223) prošao je sve CI pragove.
- Post-merge CI run [49397509071](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49397509071) prošao je; backend/frontend, container/supply-chain, docs, CI gate i mapirani critical-flow E2E su zeleni. PostgreSQL + Redis job je u tom post-merge runu bio skipped; pre-merge integration job je prošao.
- Traceability ostaje **700/700**, sa **475 zatvorenih / 225 otvorenih** nalaza (P1 54, P2 118, P3 53 otvorenih).
- Full E2E suite nije pokrenut ručno; CI je izvršio samo mapirani critical-flow subset. Full E2E ostaje odgođen do kraja vala.

Paket je bez migracije i ne mijenja gate pragove.

## 5. Granice

W1.14 dokazuje samo centralno vlasništvo i wiring reda tri globalna HTTP enhancera. Ne tvrdi da su sve tadašnjih 641 ruta semantički pravilno autorizovane; to je odvojeno od route manifest snapshot-a i postojećih auth/scope testova. Ostali nalazi iz audit 44 — uključujući rate-limit, metrics/trace i raw-body scope — ostaju izvan ovog paketa.

## 6. Nezavisna post-review provjera (W1.14 closeout)

Pregledani su nalaz `BA-xcut-19`, PR #207, centralni Nest provider manifest, `AppModule`/`WorkerModule`, feature-module DI exporti, AST ownership gate, wiring snapshot i pozitivni/negativni testovi.

| Zahtjev | Nalaz pregleda |
|---|---|
| Jedan vlasnik za globalne HTTP enhancere | Tri `APP_*` bindinga (`APP_GUARD`, `APP_INTERCEPTOR`, `APP_FILTER`) postoje samo u `GlobalHttpPolicyModule`; feature moduli više ne instanciraju svoje duplikate. `useExisting` pokazuje na jednu instancu svake konkretne klase. |
| Stabilan ugovor i redoslijed | Runtime validator i typed manifest zaključavaju tačno tri tokena, klase, `useExisting` i redoslijed registracije. Nest i dalje određuje izvršni red po kategoriji enhancer-a; dokumentacija to ispravno razlikuje od redoslijeda provider niza. |
| Ispravne DI granice | Globalni modul uvozi `InstallModule` i `AuthorizationModule`; guard/interceptor zavisnosti su eksplicitno izvezene, umjesto da slučajno dolaze iz `AppModule` importa. `HttpRequestExceptionFilter` nema feature-module zavisnosti. |
| API-only politika | `AppModule` uvozi centralni modul, `WorkerModule` ne. AST/wiring gate provjerava oba root grafa i sprečava da se HTTP enhanceri tiho uvedu u worker. |
| Regresije centralizacije se otkrivaju | AST gate provjerava centralni manifest, APP tokene, implementacijske klase, root importe i wiring snapshot; negativni testovi pokrivaju missing/duplicate/reorder/wrong implementation i feature/worker registraciju. |
| Scope je ispravno ograničen | Paket ne prepravlja route auth semantiku, `APP_PIPE`, middleware ni poslovna pravila. Route manifest je inventar/wiring dokaz, ne dokaz da je svaka ruta semantički ispravno autorizovana. |

**Dokumentacijske razlike koje su ispravljene ovim closeoutom:** execution plan je još govorio da će PR/merge dokaz biti dopisan, iako članak 487 već bilježi PR #207 i merge commit; audit 44 je imao istu zastarjelu rečenicu. Obje su usklađene s postojećim merge dokazom. Brojevi **641 ruta / 13 `wiring:test` testa** u izvornom članku su historijski PR #207 rezultat. Trenutni manifest ima **642 rute** i `wiring:test` ima **14/14** jer je naknadno dodana javna `/health/e2e-target` ruta i još jedan ownership test; W1.14 ne preuzima odgovornost za semantičku klasifikaciju te kasnije rute.

**Zaključak:** pregled nije našao nedostajuće `APP_*` registracije, dupli ownership niti pogrešan DI scope u W1.14 implementaciji. Nije potreban funkcionalni code fix. Glavni propust koji je pronađen bio je zastarjela dokumentacijska napomena, sada ispravljena; dodatno je post-review potvrdio aktualno proširenje wiring gatea bez mijenjanja W1.14 scopea.

**Nezavisne provjere:** `nest build` prošao; `wiring:check` prošao (99 controllera, 642 rute, 3 centralna providera); `wiring:test` **14/14**; `app.module.spec` 2/2; worker/scheduled/shutdown suites 5/5; global-policy + guard/interceptor/filter suiteovi **17/17**; ESLint nad relevantnim fajlovima prošao; docs guard, backend traceability **700/700** i `git diff --check` prošli. Jedan kombinovani `test:wiring` Jest proces završio je OOM poslije tri suite-a, zato su svih pet suiteova ponovo izvršeni zasebno i prošli — OOM se ne predstavlja kao testni prolaz.

PR #207 je prošao pre-merge backend build/test, PostgreSQL + Redis integration, container, frontend, docs, CI gate, mapirani critical-flow E2E i Perf smoke; detalji ostaju u §4. Full E2E je namjerno odgođen do kraja vala. Nema migracije ni produkcijske DB operacije.

**Status:** W1.14 (`BA-xcut-19`) je implementiran, CI-jem dokazan i nezavisno pregledan; post-review closeout se vodi kroz PR [#221](https://github.com/mudzy992/help-desk-enterprise/pull/221).
