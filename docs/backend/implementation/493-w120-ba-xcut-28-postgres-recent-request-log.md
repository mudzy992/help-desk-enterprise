# W1.20 — `BA-xcut-28`: recent request log pohranjen u PostgreSQL

**Status: implementacija u toku; paket nije zatvoren.** Izvorni paket i svi obavezni audit/registry/master-plan/generated-plan/ledger zapisi su u zajedničkom commit-u `f9de18e1`; post-commit E2E typecheck popravka, nightly triage i Actions variable wiring se završavaju kao dopunski closeout na istom PR-u.

## Nalaz i odluka

Procesni `RecentRequestLogBuffer` nije dijeljen među API instancama i nestaje pri restartu, pa support bundle može izostaviti logove nastale na drugoj instanci. Korisnik je odobrio PostgreSQL kao trajno, dijeljeno spremište i zasebno odobrio tačno imenovani izuzetak budućeg prefiksa za migraciju `20280119120000_w120_recent_request_log`. Ovo odobrenje nije odobrenje za deploy ili primjenu migracije.

## Implementacija u radnom stablu

- Dodan je Prisma model i migracija za operativne recent request log zapise.
- `RecentRequestLogStore` upisuje u ograničenim batch-ovima, zadržava neuspjele zapise u ograničenom retry baferu i provodi retention i maksimalan broj redova.
- `RequestContextLogger` prosljeđuje samo sanitizirani zapis; support bundle čita dijeljeno spremište.
- Dodani su unit testovi, test integracije PostgreSQL-a preko dvije instance i E2E test support bundlea. Korisnik je potvrdio da se zadržava `20280119120000_w120_recent_request_log`: današnji datum bi bio prije postojeće `20280118120000` migracije i ne bi bio posljednji u Prisma redoslijedu.
- Migration chronology checker/baseline/order i schema sentinel su ažurirani za odobreni migration prefix.

## Dokazi do sada

- `npm run db:validate`: prošao.
- `npm run db:migration-lifecycle:check`: prošao (156 migracija).
- `npm run db:migration-timeline:check`: prošao (156 migracija; dva tačno odobrena izuzetka; drugi budući prefiksi odbijeni).
- `npm run db:migration-timeline:test`: 14/14 prošlo.
- Fokusirani Jest za store/logger/sanitizaciju/support bundle/schema sentinel: 5 suiteova, 17 testova prošlo.
- `npm run build` (`nest build`): prošao.
- `npm run wiring:check`: prošao (99 controllera, 642 ruta).
- `npm run audit:traceability`: prošao (700/700; 175 P1, 372 P2, 153 P3; 480 zatvoreno, 220 otvoreno).
- Puni backend `npm run lint -- --max-warnings=0`: prošao; selekcijski testovi E2E-a 24/24 prošli. Izmijenjeni E2E spec se kompilira/lista (`playwright test --list`: 1 test), ali runtime E2E nije pokrenut.
- Trenutna E2E selekcija nad promijenjenim fajlovima: `specs=42,43,47,64`, `fallback=false`; to je selekcija, ne rezultat dispatch izvršenja.
- Ciljani ESLint direktno u `e2e/` nije izvršen: E2E paket nema ESLint konfiguraciju; `npx` je pokušao povući ESLint 10 izvan deklarisanog paketa i odbio legacy config. Playwright paket instaliran iz lockfilea; npm audit prijavio 1 high advisory.
- `npm run test:integration-harness`: 30/30 prošlo; time je potvrđena registracija integracijskog suitea, ne njegova realna PostgreSQL izvršivost.
- Real PostgreSQL integracija je prošla u PR CI runu `50757409997`, job `156628392925` (uključujući replay svih migracija kroz disposable release migrator i real integration suites), te u dnevnom CI runu `50745870867`, job `156623596274`. To potvrđuje migracijski rehearsal u disposable CI bazi, ne produkcijsku primjenu.
- Dnevni full E2E run `50745870867` bio je `131 passed / 1 failed / 1 flaky / 2 skipped`; jedini finalni pad bio je nezavisni spec 58, a `/health` imao je jedan oporavljeni timeout od 15 s. Ciljani retry `specs=58`, `retries=0` u runu `50766835039` prošao je `1/1` prvi pokušaj. Dnevni run je zato i dalje formalno crven; triage je zabilježen u §2.4 plana, bez izmjene speca.
- PR E2E run `50757409997`, job `156632272312`, pao je na TypeScript compile grešci u novom specu (`Response.ok` boolean je bio pozvan kao funkcija). Ispravljeno; `npx tsc --noEmit -p tsconfig.json` sada prolazi lokalno. PR CI treba ponovo pokrenuti nakon ovog popravka.
- GitHub Actions workflow sada daje prednost repository variable `vars.E2E_DATABASE_URL`, uz backward-compatible secret fallback; workflow guard test to provjerava.
- E2E runtime za W1.20 još nije validan do primjene migracije na disposable E2E bazi i redeploya; korisnik je rekao da će to uraditi nakon PR mergea uz izričit upit. Nema produkcijskog deploya niti primjene migracije.

## Preostalo prije zatvaranja

Ponovo pokrenuti PR CI nakon TypeScript ispravke i workflow var promjene; spojiti PR po korisnikovom nalogu; zatim tražiti od korisnika da primijeni migraciju na odobrenu bazu i sačekati redeploy prije stvarnog W1.20 E2E dispatcha (`64`). Zatvaranje paketa ostaje blokirano dok se ne potvrdi E2E nakon migracije/redeploya, te se ne dobije konačan zeleni CI/dispatch dokaz. Paketu se ne smije dodijeliti status zatvoreno prije tih dokaza.
