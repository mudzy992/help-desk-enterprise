# W1.20 — `BA-xcut-28`: recent request log pohranjen u PostgreSQL

**Status: zatvoreno.** Paket je implementiran i potvrđen kroz PostgreSQL/Redis integration, PR CI, k6 perf i korisnički vidljivi post-merge E2E spec 64. Kod ostaje bez raw search terms u telemetryju. Migration prefix `20280119120000_w120_recent_request_log` zadržan je po odobrenju vlasnika; korisnik je potvrdio da je migracija primijenjena i da je redeploy završen. Agent nije pokretao produkcijski deploy niti primjenjivao migraciju.

## Nalaz i odluke

Procesni `RecentRequestLogBuffer` nije dijeljen među API instancama i nestaje pri restartu, pa support bundle može izostaviti logove nastale na drugoj instanci. Korisnik je odobrio PostgreSQL kao trajno, dijeljeno spremište i zasebno odobrio tačno imenovani izuzetak budućeg prefiksa za migraciju `20280119120000_w120_recent_request_log`. Ovaj izuzetak nije odobrenje za deploy ili primjenu migracije.

## Implementacija

- Dodani Prisma model i migracija za operativne recent request log zapise; upis ide u ograničenim batch-ovima, sa bounded retry bufferom, retentionom i gornjom granicom redova.
- `RequestContextLogger` prosljeđuje samo sanitizirani zapis, a support bundle čita shared PostgreSQL store.
- Post-merge E2E triage otkrio je dva produkcijska kvara: limitirani support-bundle upit mogao je dati prednost starijim logovima, a `DB_QUERY_METRICS=false` je gasio i request completion log koji je potreban support bundleu. Upit sada prvo uzima najnovijih 50.000 redova pa ih vraća hronološki; completion zapis ostaje aktivan uz query count označen kao `disabled`. `e2e/tests/64-support-bundle-recent-request-log.spec.ts` nije mijenjan.
- Migration chronology checker/baseline/order i schema sentinel ažurirani su za odobreni prefix.

## Dokazi

### Lokalni backend i audit

- Fokusirani request-log store Jest: 4/4; nakon korekcije i `RequestMetricsMiddleware` zajedno sa storeom: **13/13**.
- `npm run db:validate`: prošao; migration lifecycle/timeline: **156 migracija**, chronology testovi **14/14**.
- `nest build`: prošao.
- Backend ESLint `--max-warnings=0`: prošao.
- `wiring:check`: **99 controllera, 642 ruta**.
- `npm run audit:traceability`: **700/700**, P1=175, P2=372, P3=153; **481 zatvoreno / 219 otvoreno** nakon regeneracije findings plana.

### CI, PostgreSQL/Redis i perf

- PR #228 run [`50767550866`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/50767550866): završio zeleno prema provjeri i potvrdi korisnika.
- PR #230 run [`50786339931`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/50786339931): CI gate zelen; backend/frontend/container checks i PostgreSQL + Redis integration prošli. PG+Redis job `156725635407` replayovao migracije kroz disposable release migrator i izvršio stvarne integration suites.
- k6 perf run [`50786339910`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/50786339910): zelen, smoke i query-budget korak prošli.
- PR #230 je spojen u `master` merge commit `64481e867c9b796f0b27b7d9014f449554883d8e`.

### Zvanični E2E

- Nakon korisnikove potvrde da je server ponovo dostupan, pokrenut je targeted dispatch `specs=64`, `max_failures=8`, `retries=0` nad `master` SHA `64481e867c9b796f0b27b7d9014f449554883d8e`.
- Run [`50803928780`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/50803928780), E2E job `156784906227`: **1 passed / 0 failed / 0 flaky / 0 skipped**. Playwright izvještaj bilježi `expected=1`, `unexpected=0`; target attestation i preflight prošli.
- Raniji post-merge run `50790315764` prvo je pao na deploy wait dok server nije odgovarao, a naredni pokušaj dosegao je E2E setup tokom oporavka servera i pao na super-admin MFA autentifikaciji. To nije rezultat konačnog spec 64 dispatcha; poslije korisnikove potvrde servera, ciljani run iznad prošao je kompletno.

## Closeout

Migracija `20280119120000_w120_recent_request_log` je, prema korisnikovoj potvrdi, primijenjena; cilj je bio redeployan i verifikovani disposable E2E target uspješno je izvršio spec 64. Audit, registry, master plan, generisani findings plan i execution ledger zatvoreni su zajedno u closeout commitu. Nema otvorene W1.20 stavke.
