# W1.21 — BA-xcut-32: Seed koristi zajednički Prisma client

## Opseg i promjena

Seed entrypoint više ne pravi vlastiti `PrismaClient` + `PrismaPg` samo sa `DATABASE_URL`. `runDatabaseSeed()` instancira zajednički `PrismaService`, eksplicitno poziva `$connect()` prije seed upisa, zatim poziva postojeće SLA i manual-directory seed funkcije i uvijek poziva `$disconnect()` u `finally`. Time seed koristi istu transport validaciju, zajedničku pool konfiguraciju, instrumentirani `pg.Pool`/DB query metric i lifecycle kao aplikacija. Nema promjene modela, migracije, SQL semantike ni seed podataka.

## Test prvo (red → green)

- Prije implementacije dodan `src/seed-database.spec.ts`; `npx jest --runInBand --runTestsByPath src/seed-database.spec.ts` pao je na nedostajućem `runDatabaseSeed` exportu (1 suite nije mogao kompajlirati, 0 testova), tj. dokazano crveno prije promjene.
- Nakon implementacije isti test prolazi **2/2**: zajednički `PrismaService` je factory, `$connect` je prije seed funkcija, slijed seedova je očuvan, disconnect se izvršava i pri seed grešci.
- Ciljane seed suiteove: SLA i directory catalog; zajedno **3 suite / 10 testova passed**.
- `database-instrumentation.integration.spec.ts` je lokalno **skipped** (integration URL nije konfigurisan; 3 test casea); lokalna izolovana PG/Redis integracija nije izvodljiva jer Docker CLI nije instaliran (`docker: command not found`). PR CI je zato dao obavezni pravi PostgreSQL + Redis dokaz: run `50819358017`, job `156860244323` passed (32m58s), uključujući sve real PostgreSQL integration suites. Nema Redis ponašanja u seed kodu; CI job pokrenuo je i Redis contract suiteove.

## Acceptance dokaz

- `npm run build` (`nest build`): passed.
- `npm run security:unused-code` (`eslint . --max-warnings=0`): passed; nema promjena u zaštićenim specovima.
- `npm run wiring:check`: passed, **99 controllera / 642 ruta** (authenticated 621, public 20, webhook 1).
- `npm run audit:traceability`: passed **700/700**, P1=175, P2=372, P3=153; nakon closeouta **482 zatvoreno / 218 otvoreno**.
- Seed suiteovi: **3/3 suite, 10/10 testova**; `git diff --check`, docs guard i docs/finding-plan guard testovi passed (33/33).
- E2E: nema korisniku vidljive UI/API promjene pa novi E2E spec nije primjenjiv. Ipak, mapirani critical-flow CI job prošao je **28 passed / 0 failed / 0 flaky / 0 skipped**. Prvi pokušaj nije došao do testova: GitHub runner nije primao health response osam minuta i E2E attestation nije bila dostupna; ovo je stack/okolina, ne test/code pad. Retry je prošao; povremeni runner health timeout se ponovo pojavio ali stack se oporavio prije kraja.
- PR #232 CI na završnom headu `181e0ede` [`50828267992`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/50828267992) je green: backend build/test `156868881611`, PostgreSQL + Redis real integration `156868881412`, Docs guard `156868881456`, E2E `156874474811` (**28 passed / 0 failed / 0 flaky / 0 skipped**), CI gate `156892145393`; frontend/container jobs takođe passed. Perf smoke [`50828268036`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/50828268036) passed. Prvi CI pokušaj na istom source codeu (`50819358017`) je imao stack-health outage/attestation fail prije testova; failed E2E posao je ponovljen i prošao.

## Granice i status

Jedan nalaz, jedan paket: samo `BA-xcut-32`. Bez migracije i bez produkcijske DB operacije. Nema odstupanja u redoslijedu Vala 1. Faza 0 je zatvorena u execution ledgeru prije izmjene; prethodni W1.20 PR #231 je merged. Nijedan E2E spec nije mijenjan; spec 64 ostaje netaknut. **W1.21 / BA-xcut-32 zatvoren** uz PR #232; konačni CI/perf checkovi su zeleni.
