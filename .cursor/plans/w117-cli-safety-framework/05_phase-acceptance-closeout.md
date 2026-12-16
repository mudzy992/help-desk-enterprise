# Faza 5 — Acceptance, CI i dokumentacioni closeout

**Status (2026-10-29):** schema/store, ciljani unit testovi, lokalna validacija i registracija integration suitea su u radnom stablu. `config-version-snapshots backfill` je jedini pregledani production CLI caller koji koristi zajednički checkpoint store; pregled ostalih resumable/batch callera je završen i njihovi postojeći domenski ugovori ostaju nepromijenjeni. Vlasnik je izabrao retenciju od 365 dana od `finishedAt` za terminalne operacije i njihovu cjelokupnu event historiju; `RUNNING`/`CHECKPOINTED` nisu podobni, a purge put nije odobren. Migracija je u commitu `e424fdf`; korisnik prijavljuje apply, ali target nije nezavisno potvrđen. Mjerenjem potkrijepljena kalibracija CLI budžeta, real-PostgreSQL izvršavanje, Docker image/runtime, mapped E2E i CI/PR acceptance cijelog izvornog koda su i dalje otvoreni, pa W1.17 closeout nije dozvoljen.

## Test/build matrix

- Ciljani Jest za `backend/src/cli/safety/**`, svaki usvojeni CLI spec i audit-log schema/compatibility ugovor.
- Real-PostgreSQL isolated integration za operator lookup, `started`/checkpoint/completed atomicity, restart/resume, failed audit write, target mismatch i budgets. CI runner mora stvarno izvršiti svaki novi integration spec — dodati ga u `backend/scripts/run-isolated-integration.mjs` i njegov completeness guard.
- Prisma generation/build (`npm run db:ensure-generated`, `npm run build`), `tsc --noEmit`, izmijenjeni ESLint `--max-warnings=0`, `npm run wiring:check` (broj i route/provider baseline ne smiju se mijenjati bez razloga), `npm run test:integration-harness`, `npm run container:check`/`:test`, `npm run audit:traceability`/`:test`.
- CLI manifest guard mora dokazati coverage svih source entrypointova, package scripts, Docker/runbook direct invocations i workflow callers.
- Production container artifact test potvrđuje da `ensure-e2e-actors` executable nije kopiran. Workflow contract test potvrđuje runner-side opt-in actor path, DB tunnel target validation i stdin-only secrets.
- Nakon PR/merge: CI gate i mapped E2E critical flows. Specifikacija full E2E ostaje po planu za kraj vala; `skipped` se nikad ne prijavljuje kao passed.

## Dokumentacija u istom package commit-u

- Statusni izvještaj `docs/backend/implementation/490-w117-ba-xcut-25-cli-safety-framework.md` evidentira lokalnu implementaciju i otvorene acceptance gateove; nije finalni closeout. Broj 490 je sljedeći nakon postojećeg članka 489.
- Audit 44 §11: zatvoriti samo dokazani dio, upisati poznate izuzetke i preostali W1.21 boundary; source audit BA status ažurirati nakon acceptance.
- `BACKEND-FINDINGS-REGISTER.md`, `backend-findings-plan.json`, `BACKEND-IMPLEMENTATION-MASTER-PLAN.md`, `EXECUTION-PLAN-REMAINING.md` (sekvence, paketni ledger, §13 evidence), `.cursor/plans/.../CHECKLIST.md`, `CHANGELOG.md`, `HANDOFF.md`.
- Runbooke/`e2e/README.md`/CI opise ažurirati za novi approved invocation, resume i E2E test-only provisioning; ne ostavljati zastarjele `docker exec ... ensure-e2e-actors.js` komande u production contextu.

## Definition of done

- Svaka mutirajuća CLI komanda u manifestu koristi shared safety context ili ima zatvoreno, testirano bootstrap/read-only izuzeće.
- Target, actor, reason, confirmation, write outcome, counts, digests, statement/transaction budgets i resume status su dokazivi bez secret/PII curenja.
- Produkcijski backend runtime image nema `ensure-e2e-actors`; E2E opt-in provisioning radi preko odvojenog test-only puta kroz postojeći SSH DB tunnel.
- Svi navedeni lokalni gateovi i stvarni CI integration/E2E gateovi prolaze; audit/traceability brojevi su generisani i usklađeni.
- PR merge dokaz i package closeout su dokumentovani; finding `BA-xcut-25` se tek tada označava zatvorenim.
- W1.21 `BA-xcut-32` ostaje otvoren do vlastitog paketa.