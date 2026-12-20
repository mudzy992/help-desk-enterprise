# W1.19 — `BA-xcut-27`: API bootstrap registruje shutdown hook jednom

**Status:** implementacija je u toku; finding ostaje otvoren do PR/CI closeouta.
**Opseg:** ukloniti dupli `enableShutdownHooks()` poziv iz API bootstrapa, uz izvršni regression test.
**DB/migracija:** nije primjenjivo; nema DB/Redis ponašanja ni migracije.

## Faza 0 — baseline prije paketa

Najnoviji dostupan puni CI run prije W1.19 izmjene je PR run [`50667105546`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/50667105546), zelen: backend build/test, PostgreSQL + Redis integration, frontend, container/supply-chain, Docs guard, mapped E2E critical flows i CI gate su prošli. E2E: **28 passed, 0 failed, 0 flaky, 0 skipped**. Summary prijavio je jedan izolovan `/health` timeout s GitHub runnera koji se oporavio; E2E suite je ipak završio potpuno zeleno. Nema nerazjašnjenog crvenog baseline gatea.

## Nalaz i promjena

`backend/src/main.ts` pozivao je `application.enableShutdownHooks()` odmah nakon ulaznog trace-context middleware-a i ponovo nakon pokretanja event-loop lag monitora. Nest application instanci shutdown listeneri su se time registrirali dvaput.

Uklonjen je kasniji duplikat; postojeći rani poziv ostaje, pa Nest i dalje prima shutdown signal. Event-loop lag monitor `beforeExit` cleanup nije izmijenjen.

## Regression test

`backend/src/main-shutdown-hooks.spec.ts` broji bootstrap pozive i zahtijeva tačno jedan `enableShutdownHooks()` poziv. Test je prvo izvršen uz oba poziva i pao s `Expected length: 1 / Received length: 2`; nakon uklanjanja drugog poziva prolazi **1/1**.

## Lokalna validacija do sada

- Regression spec: 1/1 passed; dokazani crveni test prije uklanjanja duplikata.
- `npm run build`: passed.
- ESLint `--max-warnings=0` nad `main.ts` i regression spec: passed.
- `wiring:check`: 99 controllera / 642 ruta / authenticated 621, public 20, webhook 1, worker 1; `wiring:test` 14/14.
- E2E selector za `backend/src/main.ts` i pripadajući regression spec bira `specs=47`, `fallback=false`; selector testovi 23/23.
- Findings traceability 700/700, 479 zatvoreno / 221 otvoreno; docs guard prolazi.
- PR/CI dokaz još nije dostupan; nalaz ostaje otvoren.

Nema korisniku vidljivog ponašanja, deploymenta, migracije niti produkcijske DB operacije u scopeu ovog popravka.
