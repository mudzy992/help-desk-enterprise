# W1.20 — `BA-xcut-28`: recent request log pohranjen u PostgreSQL

**Status: implementacija u toku; paket nije zatvoren.** Ovaj zapis prati rad na istoj grani i mora se dovršiti zajedno s auditom, registrom, glavnim planom, generisanim planom nalaza i ledgerom prije commita paketa.

## Nalaz i odluka

Procesni `RecentRequestLogBuffer` nije dijeljen među API instancama i nestaje pri restartu, pa support bundle može izostaviti logove nastale na drugoj instanci. Korisnik je odobrio PostgreSQL kao trajno, dijeljeno spremište i zasebno odobrio tačno imenovani izuzetak budućeg prefiksa za migraciju `20280119120000_w120_recent_request_log`. Ovo odobrenje nije odobrenje za deploy ili primjenu migracije.

## Implementacija u radnom stablu

- Dodan je Prisma model i migracija za operativne recent request log zapise.
- `RecentRequestLogStore` upisuje u ograničenim batch-ovima, zadržava neuspjele zapise u ograničenom retry baferu i provodi retention i maksimalan broj redova.
- `RequestContextLogger` prosljeđuje samo sanitizirani zapis; support bundle čita dijeljeno spremište.
- Dodani su unit testovi, test integracije PostgreSQL-a preko dvije instance i E2E test support bundlea; potonja dva još nisu izvršena u ovom okruženju.
- Migration chronology checker/baseline/order i schema sentinel su ažurirani za odobreni migration prefix.

## Dokazi do sada

- `npm run db:validate`: prošao.
- `npm run db:migration-lifecycle:check`: prošao (156 migracija).
- `npm run db:migration-timeline:check`: prošao (156 migracija; dva tačno odobrena izuzetka; drugi budući prefiksi odbijeni).
- `npm run db:migration-timeline:test`: 14/14 prošlo.
- Fokusirani Jest za store/logger/sanitizaciju/support bundle: 4 suitea, 13 testova prošlo.
- `npm run build` (`nest build`): prošao.
- `npm run wiring:check`: prošao (99 controllera, 642 ruta).
- `npm run audit:traceability`: prošao (700/700; 175 P1, 372 P2, 153 P3; 480 zatvoreno, 220 otvoreno).
- Puni backend `npm run lint -- --max-warnings=0`: prošao; selekcijski testovi E2E-a 24/24 prošli. Izmijenjeni E2E spec se kompilira/lista (`playwright test --list`: 1 test), ali runtime E2E nije pokrenut.
- Trenutna E2E selekcija nad promijenjenim fajlovima: `specs=42,43,47,64`, `fallback=false`; to je selekcija, ne rezultat dispatch izvršenja.
- Ciljani ESLint direktno u `e2e/` nije izvršen: E2E paket nema ESLint konfiguraciju; `npx` je pokušao povući ESLint 10 izvan deklarisanog paketa i odbio legacy config. Playwright paket instaliran iz lockfilea; npm audit prijavio 1 high advisory.
- `npm run test:integration-harness`: 30/30 prošlo; time je potvrđena registracija integracijskog suitea, ne njegova realna PostgreSQL izvršivost.
- PostgreSQL integracija nije pokrenuta: u okruženju nema `PRIVACY_IT_DATABASE_URL`/`DATABASE_URL`, a naredba `npm run test:integration -- --help` je zaustavljena harnessom uz `DATABASE_URL je obavezan`. Test postoji i treba ga izvršiti u CI/izolovanom PG okruženju; to nije dokaz da je cross-replica ponašanje prošlo.
- E2E nije pokrenut: nema E2E API/DB/credential varijabli. Nema `dispatch specs="<n>"` rezultata.
- Nema push/PR CI runova za ovu promjenu; nema deploya ni primjene migracije.

## Preostalo prije zatvaranja

Pokrenuti real PostgreSQL integraciju i mapirani E2E (`64`), pribaviti dispatch i CI run ID-eve, provjeriti migration deployment rehearsal bez produkcijskog deploya, dovršiti package-level audit/registry/master-plan/generated-plan/ledger usklađivanje i provjeriti puni build/lint/wiring/traceability nakon konačnih izmjena. Paketu se ne smije dodijeliti status zatvoreno prije tih dokaza.
