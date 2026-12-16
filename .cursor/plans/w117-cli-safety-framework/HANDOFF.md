# W1.17 handoff

## Trenutni status

- `BA-xcut-25` (P2) ostaje **otvoren**; ovo je aktivni handoff, ne closeout.
- Aktivna grana: `arena/864951a6-help-desk-enterprise`; HEAD `e424fdfaf681b650319390f4fff256af76bde1f4`. Taj commit sadrži samo migraciju, Prisma enum/model i redoslijed/timeline registraciju; ostatak W1.17 implementacije ostaje nekomitovan. Push run `49756277330` i master run `49756584334` su prošli; u oba je PostgreSQL + Redis integration bio `skipped`. Master run je prošao E2E critical flows i `CI gate`. Korisnik je prijavio migration apply i redeploy, ali cilj/deploy nisu nezavisno provjereni. Trenutno nema W1.17 PR-a; origin branch i `master` su na provjeri oba pokazivali na `e424fdf`.
- Scope je samo W1.17. W1.21 / `BA-xcut-32` common-pool, metrics i startup rad ostaje izvan scopea.
- Korisnik je odabrao dedicated persisted checkpoint store i odobrio tačno jedan W1.17 hronološki izuzetak: `20280118120000_w117_cli_operation_checkpoints`, iza `20280117120000_w386_audit_webhook_bigint_counters`. Izuzetak je pinovan u timeline checker/baseline i ne odobrava druge buduće prefikse ni relabeling ranijih migracija. Korisnik je sada prijavio da je migracija primijenjena; target i zapis nisu dostupni za nezavisnu potvrdu u ovoj sesiji.

- Read-only pregled resumable/batch caller-a je završen: samo `config-version-snapshots backfill` koristi novi generički checkpoint store; ostali pregledani tokovi zadržavaju vlastite domenske lease/cursor/CAS/ledger/idempotency zaštite. Vlasnik je izabrao retenciju od 365 dana od `finishedAt` za terminalne (`COMPLETED`/`FAILED`) operacije i njihovu kompletnu event historiju; `RUNNING`/`CHECKPOINTED` nisu purge-eligible. Nema odobrenog ni implementiranog purge puta.

## Implementirano u radnom stablu

- Prisma schema i migracija dodaju `CliOperationCheckpoint` i `CliOperationCheckpointEvent`. Operation identitet veže UUID, registrovanu komandu/verziju, environment, target fingerprint, safe input digest, stanje i status. DB-time lease/token, expiry i sequence fencing odbijaju zastarjele workere; cursor/brojači su ograničeni; checkpoint event bilježi cursor i before/after digest. Migracija dodaje zatvorene provjere i zabranu `UPDATE`/`DELETE` nad eventima. `AuditLog` je audit dokaz, ne resume izvor.
- `backend/src/cli/safety/cli-operation-checkpoints.ts` računa trenutni state digest unutar DB transakcije. Claim/reclaim provjerava command/version/target/input/state identitet. Domain chunk, post-state read, head CAS, checkpoint event i audit zapis se commit-uju atomarno; complete/fail koriste lease fence. Domain callback mora zadržati vlastite lock/CAS zaštite od konkurentnih domain upisa.
- `config-version-snapshots backfill` je prvi production CLI call-site u radnom stablu: command verzija je 2; UUID se generiše ili validira; manifest-budget-validated `pageSize` i selector ulaze u safe input digest; version-keyset cursor i transaction-bound state reader ograničavaju continuation-state na sljedeću stranicu. Row-content CAS ne prepisuje postojeći hash i latest stored hash se provjerava prema izračunatom integritetu. Ostali postojeći domain-specific checkpoint sistemi nisu zamijenjeni blanket API-jem.
- Real-PostgreSQL spec u `backend/src/cli/safety/cli-operation-checkpoints.integration.spec.ts` je registrovan u izolovanom integration runneru i registry testovima. Pokriva expiry/reclaim/restart, target/input/state mismatch, stale/concurrent workere, checkpoint recovery, completion, audit failure rollback i caller adoption. Registracija nije izvršavanje protiv PostgreSQL-a.

## Lokalna validacija u ovoj iteraciji

- `npm run build` prošao; prebuild je potvrdio da je generated Prisma client kompletan.
- Fokusirani Jest: **2 suitea prošla / 10 testova prošlo**; real-PostgreSQL suite je **preskočio 3 testa** jer `PRIVACY_IT_DATABASE_URL` nije dostupan u lokalnom shellu. Korisnik je prijavio da su sva tri DB URL-a postavljena kao GitHub Secrets; vrijednosti nisu dostupne ovoj sesiji.
- `npm run cli:safety:check`: **19 komandi / 27 source fajlova**; `npm run cli:safety:test`: **16/16**; targeted ESLint prošao.
- `npm run test:integration-harness`: **30/30** registry/runner testova; to nije PostgreSQL dokaz.
- `wiring:check`: **99 controllera / 642 rute**; `wiring:test`: **14/14**.
- `container:check` prošao; statički `container:test`: **8/8**. Docker image build i runtime probe nisu izvršeni.
- Docs guard: **32 stranice / 8 prevoda / 10 provjera**; docs testovi **9/9**.
- `audit:traceability`: **700/700**, P1=175 / P2=372 / P3=153, **477 zatvoreno / 223 otvoreno**; findings testovi **24/24**.
- `npm run db:validate` je prošao. Migration policy check: **155 migracija**, testovi **3/3**. Migration lifecycle check: **155 migracija**, testovi **15/15**. Timeline check: **155 migracija**, 100 trenutno budućih od 106 zamrznutih baseline prefiksa, četiri prihvaćena istorijska defekta i nula novih budućih prefiksa; timeline testovi **12/12**.
- Ovi rezultati su lokalni. Korisnik je prijavio migration apply, redeploy i da su `DATABASE_URL`, `PRIVACY_IT_DATABASE_URL`, `E2E_DATABASE_URL` GitHub Secrets; vrijednosti i identitet cilja nisu dostupni ovoj sesiji. Real-PostgreSQL test nije izvršen. Push run `49756277330` i master run `49756584334` su uspješni, ali PostgreSQL + Redis integration je u oba `skipped`; master run je prošao E2E critical flows. Oba provjerila samo commit `e424fdf`, koji ne sadrži nekomitovani W1.17 izvorni kod. Nema W1.17 PR acceptance ni nezavisno provjerenog deployment dokaza. Full backend Jest nije izvršen; raniji full-suite pokušaj završio je Node heap greškom.

## Preostali acceptance

1. Vlasnik je izričito odobrio već definisani disposable CI target za W1.17 DB mjerenja i acceptance: GitHub Actions workflow `.github/workflows/ci.yml`, job **Backend PostgreSQL + Redis integration**, service `postgres:17-alpine`, logical baza `servicedesk_integration`. Service je job-scoped; isolated integration runner pravi i uklanja zasebnu bazu po specu. Target nije produkcijska ni E2E logička baza i job koristi workflow-local URL-ove, ne GitHub Secrets. Odobrenje ne uključuje full E2E. Korisnik je prijavio migration apply/redeploy, ali cilj i zapis nisu nezavisno provjereni; migraciju neću ponovo primjenjivati na korisnikov target.
2. Na pushu integration job se preskače; PR sa code diffom ga pokreće. Manual dispatch za integration traži `skip_gates=false` i `backend_integration=force`, a uz to pokreće E2E job; `specs` mora biti eksplicitno ograničen na package-mapped subset, jer prazan `specs` znači full E2E. Testovima se smije pristupiti tek nakon target odobrenja.
3. Manifest sadrži zadane statement/row/transaction/runtime limite, ali nije pronađen reprezentativan measurement record koji opravdava njihove vrijednosti. Kalibracija budžeta ostaje otvorena i mora se evidentirati bez korištenja production/E2E baze.
4. Realni PostgreSQL suite treba dokazati restart/reclaim, target/input/state mismatch, lease fencing, konkurentni claim, rollback i stvarni snapshot-backfill caller. Harness registracija nije izvršni DB dokaz.
5. Pokrenuti Docker image/runtime probe i CI/PR gateove za cijeli izvorni W1.17 commit. Integration harness i statički container check nisu runtime acceptance.
6. Pokrenuti samo package-mapped E2E prema zasebnom API-attested disposable/non-production stacku; full E2E ostaje odgođen do kraja vala.
7. `BA-xcut-25` ostaje otvoren do svih acceptance dokaza i potrebnih odluka; ne označavati deploy/merge acceptance bez njihovih dokaza.

## Sljedeći korak

Nastaviti isti W1.17 / `BA-xcut-25`: vlasnik je već odobrio job-scoped disposable PostgreSQL 17 target iz `.github/workflows/ci.yml` (`servicedesk_integration`). Sljedeće izolovati samo W1.17 package promjene iz prljavog worktreeja i pokrenuti PR CI; integration job mora zaista izvršiti registrovani real-PostgreSQL suite i prikupiti reprezentativna budžet mjerenja. Zatim završiti Docker/runtime i CI/PR provjere, pa samo package-mapped E2E na zasebnom attested disposable targetu. Caller review i retention odluka su završeni; dokumente 490, audit 44 i execution plan treba držati usklađenim s tim. Ne uključivati W1.21 / `BA-xcut-32`, ne primjenjivati migraciju ponovo i ne označavati nalaz zatvorenim bez acceptance dokaza. Full E2E ostaje za kraj vala.
