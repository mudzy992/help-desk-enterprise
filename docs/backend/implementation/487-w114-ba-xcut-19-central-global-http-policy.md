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

CI/PR/merge run IDs i završni traceability brojevi biće upisani u ovom odjeljku nakon standardnog PR → zeleni CI → merge procesa. Paket je bez migracije i ne mijenja pragove/gateove.

## 5. Granice

W1.14 dokazuje samo centralno vlasništvo i wiring reda tri globalna HTTP enhancera. Ne tvrdi da su sva 641 ruta semantički pravilno autorizovana; to je odvojeno od route manifest snapshot-a i postojećih auth/scope testova. Ostali nalazi iz audit 44 — uključujući rate-limit, metrics/trace i raw-body scope — ostaju izvan ovog paketa.
