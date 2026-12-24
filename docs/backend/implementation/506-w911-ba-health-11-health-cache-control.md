# W9.11 — BA-health-11: eksplicitna zabrana keširanja health odgovora

**Paket:** W9.11 — `BA-health-11` (P3)<br>
**Datum implementacije:** 2026-10-29<br>
**Status:** zatvoreno nakon zelenog PR CI-ja, Perf/k6, mergea i post-merge CI-ja. Nema potvrđenog produkcijskog deploymenta.<br>
**Nalaz:** odgovori provjere zdravlja ne postavljaju izričito `Cache-Control: no-store`.<br>
**Sljedeći paket nakon ovog closeouta:** W9.12 — `BA-health-12` (P3), monotonic cache clock i ograničeni replica jitter.

## Opseg i rješenje

Postavljen je `Cache-Control: no-store` na ulazu za cijelu `/health` putanju, koristeći postojeći `isHealthRoutePath` ugovor. Middleware iz [`health-response-cache-control.ts`](../../../backend/src/modules/health/health-response-cache-control.ts) montira se u `main.ts` prije CORS-a, ingress rate limita, body parsera i Nest guardova/kontrolera. Zaglavlje se zato šalje i kada odgovor nastane prije kontrolera, kada health probe vrati 503 ili kada Nest exception filter vrati 4xx/5xx; politika važi i za nepostojeću podputanju unutar `/health` prostora.

Provjerene su rute `/health`, `/health/e2e-target`, `/health/ready` i `/health/worker`. Nisu mijenjani payloadi, statusna semantika, probeovi, DB/Redis protokoli, migracije ni deployment konfiguracija.

## Regresijski i lokalni HTTP dokaz

- Prije middleware izmjene, prošireni realni Nest HTTP setup-gate test pao je na oba success slučaja: očekivao je `Cache-Control: no-store`, a `/health` je vratio zaglavlje `null` (**2 failed / 3 passed**). To potvrđuje početni nedostatak.
- Nakon izmjene, `npx jest --runInBand --runTestsByPath src/modules/health/health.setup-gate.spec.ts` — **1 suite / 7 testova passed**.
- HTTP provjere obuhvataju sve četiri HealthController rute; liveness/readiness/worker uspjeh; readiness i worker 503; startup/drain 503; health ingress 429 i 405; OPTIONS preflight 204; 404 nepoznate health putanje; i 500 iz testnog kontrolera kroz stvarni Nest exception filter. Svaki slučaj provjerava tačnu vrijednost `no-store`. Testni 500 endpoint postoji samo u fixtureu, ne u produkcijskom routeru.
- U istom proširenom testu e2e-target se provjerava uz kompletan setup i dozvoljava 200 (pozitivna disposable attestation) ili 404 (attestation nije dostupna); oba ishoda moraju nositi `no-store`.
- Lokalni health modul: **8 suiteova / 61 test passed, 0 failed; 5 real-service integration suiteova / 18 testova skipped** jer lokalni PostgreSQL/Redis env nije dostupan. Ti `skipped` testovi nisu acceptance.
- Lokalni build, targeted ESLint, `wiring:check` (**99 controllera / 642 rute**), traceability **700/700** i njegovi testovi **24/24**, Docs guard **32 stranice / 8 prevoda / 10 provjera** i docs testovi **9/9** prošli su.

## CI, Perf i merge acceptance

Finalni PR head `96e6fe59266028c7403b0a2239fdb1ebd25ebff0` prošao je:

- PR CI [`51611145868`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51611145868) — **success**, uključujući Docs guard, backend build/test, disposable PostgreSQL + Redis integration job [`159523807235`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51611145868/job/159523807235), container/supply-chain, frontend build/test, E2E critical flows job [`159528367433`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51611145868/job/159528367433) (**28/28**) i CI gate [`159539478099`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51611145868/job/159539478099).
- Perf smoke [`51611145856`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51611145856) — **success**; k6 job [`159523475748`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51611145856/job/159523475748) prošao je pragove, uključujući query budget.
- PR [#244](https://github.com/mudzy992/help-desk-enterprise/pull/244) — merged u `master` kao commit [`211e35ab8d6c7fed04fba974a81b6dfb17accef4`](https://github.com/mudzy992/help-desk-enterprise/commit/211e35ab8d6c7fed04fba974a81b6dfb17accef4).
- Post-merge master CI [`51616171618`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51616171618) na merge SHA-u — **success**; E2E job [`159544906225`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51616171618/job/159544906225) prošao je **28/28, 0 failed, 0 flaky, 0 skipped**, a CI gate [`159550426012`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51616171618/job/159550426012) je passed. PostgreSQL + Redis job u post-merge push runu bio je `skipped` po change-scope pravilu; PR integration job iznad je acceptance dokaz. `/health` watchdog je zabilježio jedan runner-side timeout među 36 proba, oporavio se prije kraja i nije izazvao E2E testni pad.

Nema DB migracije. Merge i CI ne dokazuju da je produkcijski deployment izvršen; deployment nije potvrđen.
