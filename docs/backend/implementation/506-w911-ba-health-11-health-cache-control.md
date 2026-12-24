# W9.11 — BA-health-11: eksplicitna zabrana keširanja health odgovora

**Paket:** W9.11 — `BA-health-11` (P3)<br>
**Datum:** 2026-10-29<br>
**Status:** implementacija i lokalni HTTP acceptance su završeni; nalaz ostaje otvoren do PR CI/Perf gatea i mergea. Nema CI ili produkcijskog deployment dokaza za ovaj paket.<br>
**Nalaz:** odgovori provjere zdravlja ne postavljaju izričito `Cache-Control: no-store`.<br>
**Sljedeći paket:** W9.12 tek nakon što se W9.11 prihvati po W9.0 pravilima.

## Opseg i rješenje

Postavljen je `Cache-Control: no-store` na ulazu za cijelu `/health` putanju, koristeći postojeći `isHealthRoutePath` ugovor. Middleware iz [`health-response-cache-control.ts`](../../../backend/src/modules/health/health-response-cache-control.ts) montira se u `main.ts` prije CORS-a, ingress rate limita, body parsera i Nest guardova/kontrolera. Zaglavlje se zato šalje i kada odgovor nastane prije kontrolera, kada health probe vrati 503 ili kada Nest exception filter vrati 4xx/5xx; politika važi i za nepostojeću podputanju unutar `/health` prostora.

Provjerene su rute `/health`, `/health/e2e-target`, `/health/ready` i `/health/worker`. Nisu mijenjani payloadi, statusna semantika, probeovi, DB/Redis protokoli, migracije ni deployment konfiguracija.

## Regresijski i HTTP dokaz

- Prije middleware izmjene, prošireni realni Nest HTTP setup-gate test pao je na oba success slučaja: očekivao je `Cache-Control: no-store`, a `/health` je vratio zaglavlje `null` (**2 failed / 3 passed**). To potvrđuje početni nedostatak.
- Nakon izmjene, `npx jest --runInBand --runTestsByPath src/modules/health/health.setup-gate.spec.ts` — **1 suite / 7 testova passed**.
- HTTP provjere obuhvataju sve četiri HealthController rute; liveness/readiness/worker uspjeh; readiness i worker 503; startup/drain 503; health ingress 429 i 405; OPTIONS preflight 204; 404 nepoznate health putanje; i 500 iz testnog kontrolera kroz stvarni Nest exception filter. Svaki slučaj provjerava tačnu vrijednost `no-store`. Testni 500 endpoint postoji samo u fixtureu, ne u produkcijskom routeru.
- U istom proširenom testu e2e-target se provjerava uz kompletan setup i dozvoljava 200 (pozitivna disposable attestation) ili 404 (attestation nije dostupna); oba ishoda moraju nositi `no-store`.
- `npx jest --runInBand src/modules/health` — **8 suiteova / 61 test passed, 0 failed; 5 real-service integration suiteova / 18 testova skipped** zbog nedostupnih lokalnih PostgreSQL/Redis varijabli. Ti `skipped` testovi nisu prolaz niti acceptance; ovaj header-only paket ne uvodi DB/Redis ponašanje.

Tokom proširivanja testa, početni fixture za e2e-target/exception putanje koristio je incomplete setup i zato je ispravno zaustavljen od `InstallSetupGuard` prije testne rute. Fixture je promijenjen na completed setup za te slučajeve; produktivni setup-gate ugovor nije mijenjan.

## Lokalne kapije

- `npm run build` — prošao (`nest build`; generisani Prisma klijent je već bio kompletan).
- Ciljani ESLint za `src/main.ts`, `src/modules/health/health-response-cache-control.ts` i `src/modules/health/health.setup-gate.spec.ts` sa `--max-warnings=0` — prošao.
- `npm run wiring:check` — prošao: **99 controllera / 642 rute**.
- `npm run audit:traceability` — prošao: **700/700**, **492 zatvorena / 208 otvorenih**, registar usklađen. `npm run audit:traceability:test` — **24/24 passed**.
- Docs guard `node scripts/check-docs-content.mjs` — prošao: **32 stranice / 8 prevoda / 10 provjera**; `node --test scripts/check-docs-content.test.mjs` — **9/9 passed**.
- Završni `git diff --check` — prošao.

## Granice acceptancea i handoff

PR CI, disposable-service CI job, Perf/k6, CI gate i post-merge CI nisu pokrenuti za ovaj working diff. Lokalni integration `skipped` statusi se ne računaju kao prolaz. Po W9.0 pravilu `BA-health-11` se ne zatvara dok odgovarajući PR CI/Perf dokaz i merge status ne budu evidentirani; ne tvrdi se produkcijski deployment. Nema DB migracije.

Trenutni trag i sljedeći korak nalaze se u [živom handoffu W9](../EXECUTION-PLAN-REMAINING.md) i izvornom [auditu 39](../audits/39-health.md).
