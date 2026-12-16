# W1.17 implementation checklist

Plan status: **W1.17 je aktivan; paketni acceptance nije zatvoren.** Checkbox označava dokaz za konkretan gate, ne samo prisustvo koda. Commit `e424fdfaf681b650319390f4fff256af76bde1f4` sadrži migraciju, Prisma enum/model i registraciju redoslijeda; korisnik je prijavio migration apply i redeploy, ali target nije nezavisno provjeren. Korisnik je prijavio da su `DATABASE_URL`, `PRIVACY_IT_DATABASE_URL` i `E2E_DATABASE_URL` podešeni kao GitHub Secrets; njihove vrijednosti nisu dostupne ovoj sesiji i ne dokazuju integration target. Workflow već sadrži job-scoped disposable target `Backend PostgreSQL + Redis integration` (`postgres:17-alpine`, `servicedesk_integration`), čiju je upotrebu vlasnik izričito odobrio za W1.17 DB mjerenja i acceptance. Read-only pregled caller-a je završen: samo `config-version-snapshots backfill` koristi novi generički store, a ostali pregledani tokovi zadržavaju vlastite domenske granice. Vlasnik je izabrao 365 dana od `finishedAt` za terminalne (`COMPLETED`/`FAILED`) operacije i cijelu event historiju; `RUNNING`/`CHECKPOINTED` nisu podobni za purge. Purge nije odobren niti implementiran. Otvoreni acceptance gateovi su mjerenjem potkrijepljena kalibracija CLI budžeta, real-PostgreSQL izvršavanje, Docker image/runtime, CI/PR i package-mapped E2E. Hronološko izuzeće nije deployment approval. Statusni izvještaj: [490](../../../docs/backend/implementation/490-w117-ba-xcut-25-cli-safety-framework.md).

## Faza 1 — Inventar i policy matrix

- [x] Inventar CLI entrypointa, package scripts, runbook i workflow callers je pokriven manifestom: 19 komandi / 27 source-helper fajlova.
- [x] Svaki command/mode je klasifikovan kao read-only, dry-run/apply, bootstrap ili test-only; provjereno statičkim guardom i negativnim testovima.
- [x] Manifest bilježi target, audit, actor, input privacy i postojeće transaction/batch/checkpoint granice.
- [x] Static manifest-completeness guard i negativni testovi prolaze (`cli:safety:test` 16/16).
- [x] E2E actor provisioning call graph i production-image granica su pokriveni lokalnim manifest/workflow/container contract testovima; Docker runtime još nije izvršen.
- [x] Zapisana je `db:seed` bootstrap/system actor odluka i storage smjer (dedicated checkpoint store); jedini `20280118120000` prefix izuzetak je pinovan u timeline/order/sentinel. Hronološko odobrenje nije deployment acceptance.

## Faza 2 — Shared target/invocation/operator audit

- [x] Tipizirani parser/context i odbijanje nepoznatih/dupliciranih flagova su implementirani i lokalno testirani.
- [x] Target fingerprint i redacted display izostavljaju credentials i tajne query vrijednosti.
- [x] Apply/operator/reason/confirmation/production policy je centralizovana; apply ne zavisi od env overridea.
- [x] `started` audit je fail-closed prije prvog writea.
- [x] CLI audit schema je zatvorena, a `prepareAuditEntry` ima direktne testove.
- [x] W1.5 `assets-seed-demo` regresije ostaju pokrivene.

Ove oznake potvrđuju lokalni code/unit/static dokaz; ne znače da su CI/PR, real-DB ili runtime acceptance završeni.

## Faza 3 — Transaction/statement/checkpoint

- [ ] Command-level statement/row/transaction/runtime limiti su zadani u manifestu, ali njihova kalibracija reprezentativnim mjerenjima nije dokumentovana; ostaje otvorena. Vlasnik je odobrio job-scoped disposable CI target `servicedesk_integration`, ali mjerenja još nisu izvršena.
- [x] Generic store code-level API veže operation ID za registered command/version, target fingerprint, input digest i live state digest; DB-time lease fencing, sequence CAS, bounded cursor/counts i chunk+event+audit transaction su implementirani.
- [x] Prvi production CLI call-site u radnom stablu, `config-version-snapshots backfill`, koristi command-owned safe input digest, version-keyset continuation cursor, bounded next-page state manifest, row-content CAS i shared transaction/event/audit checkpoint. Command version je podignut na 2.
- [x] Read-only pregled ostalih resumable/batch CLI tokova završen: `config-version-snapshots backfill` je jedini pregledani caller kojem odgovara novi generički store; ostali zadržavaju postojeće domenske lease/cursor/CAS/ledger/idempotency granice. Nije potrebna blanket migracija.
- [x] Vlasnik je izabrao 365 dana od `finishedAt` za `COMPLETED`/`FAILED` operacije i njihovu kompletnu checkpoint-event historiju; `RUNNING`/`CHECKPOINTED` ne ulaze u retencijski purge. Purge put nije odobren niti implementiran.
- [ ] Real PostgreSQL integration spec je autorisan/registrovan, ali još nije izvršen. Potrebni su restart, rollback, concurrent claim, target/input/state mismatch, expiry fencing i audit failure dokazi na namenskom disposable PostgreSQL 17 targetu.
- [x] Tačno imenovana migration chronology iznimka (`20280118120000_w117_cli_operation_checkpoints`) odobrena, zabilježena i reflektovana u 155-entry orderu, 106-future baselineu i schema sentinelu; ne mijenja globalno buduće-prefix pravilo.
- [ ] Real-DB/CI acceptance ostaje otvoren: korisnik prijavio migration apply/redeploy i tri DB URL-a kao GitHub Secrets, ali vrijednosti i primijenjeni target nisu vidljivi ovoj sesiji. Vlasnik je izričito odobrio odvojeni disposable PostgreSQL 17 CI target (`servicedesk_integration`); W1.17 suite još nije izvršen na njemu. Hronološko izuzeće nije deployment approval.

## Faza 4 — Adoption i production exclusion

- [x] Shared guard je primijenjen na eligible mutating CLI entrypointove iz manifesta.
- [x] Read-only/bootstrap izuzeci su eksplicitni i lokalno testirani.
- [x] `ensure-e2e-actors` odbija production prije izrade klijenta, nezavisno od allowliste i overridea.
- [x] `NODE_ENV=production` ili production target se odbija prije klijenta, bez obzira na `E2E_ALLOW_REAL_ACCOUNTS` ili druge overridee.
- [ ] Produkcijski runtime image stvarno je izgrađen/proban i potvrđeno je da ne sadrži E2E actor CLI; statički contract test nije dovoljan.
- [ ] CI target je dokazan izolovan/potrošan i neprodukcijski; bez toga je optional actor setup disabled/fail-closed i nema production `docker exec` fallbacka.
- [x] Optional E2E actor provisioning je premješten na test-only runner/tunnel, a credentials ostaju stdin-only; lokalni contract test nije stvarni E2E run.
- [x] `BA-xcut-32` common pool/metrics/startup izmjene nisu uvedene.

## Faza 5 — Acceptance i closeout

- [ ] Lokalni build, ciljani testovi i ESLint su prijavljeni kao prošli; puni backend Jest nije izvršen i realni PostgreSQL suite nije pokrenut.
- [ ] Lokalni wiring, integration-harness registracija, statički container contract i CLI manifest guard su prošli; real PostgreSQL i stvarni Docker image/runtime nisu provjereni.
- [ ] Lokalni `audit:traceability`, docs guard i docs/findings testovi su prošli; W1.17 CI gate i mapped E2E critical flows nisu dokazani.
- [ ] Audit/register/master/Execution Plan/package article su ažurirani u radnom stablu; paketni commit ostaje na čekanju acceptance dokaza.
- [ ] Izvještaj 490 i handoff su statusni, ne finalni closeout; završni §13 izvještaj i naredni paketni red čeka prihvatanje W1.17.

## Reconciliation snapshot — 2026-10-29

- Local implementation/test results and exact evidence boundaries are in [report 490](../../../docs/backend/implementation/490-w117-ba-xcut-25-cli-safety-framework.md); local pass is not CI or package closure.
- 18 manifest commands remain at `commandVersion: 1`; `config-version-snapshots` is version 2 because its resumable input/execution contract changed. Action-schema v2 and canonical digest helper exist. `config-version-snapshots backfill` submits a safe input digest, and the caller uses the generic target/input/state-bound store.
- Dedicated store/schema/migration and the generic API are implemented. `claimCliOperation` validates command version/target/input digest, computes a bounded continuation-boundary state digest through the transaction reader, and uses DB-time lease fencing. Chunk callbacks reread the state before/after in one transaction; domain CAS, event and audit commit together. Caller review is complete: only `config-version-snapshots backfill` adopts this shared API; existing domain-specific checkpoint contracts remain unchanged.
- Timeline baseline records 106 future-dated migrations (105 historical + one exact W1.17 exception); order and readiness sentinel end at `20280118120000_w117_cli_operation_checkpoints`. Other new future prefixes remain rejected. The exception is not deployment approval.
- Korisnik je prijavio migration apply/redeploy i da su `DATABASE_URL`, `PRIVACY_IT_DATABASE_URL` i `E2E_DATABASE_URL` GitHub Secrets; vrijednosti i migration target nisu dostupni za nezavisnu potvrdu. Real PostgreSQL spec je registrovan, ali nije izvršen jer varijable nisu dostupne lokalnom shellu; Docker/`pg_isready`/`psql` nisu dostupni lokalno. Push run `49756277330` i master run `49756584334` su prošli, ali je PostgreSQL + Redis integration u oba preskočen; master run je prošao E2E critical flows. Oba runa sadrže samo migraciju/schema/order, ne cijelu W1.17 implementaciju. CI job `Backend PostgreSQL + Redis integration` definiše disposable PostgreSQL 17 target `servicedesk_integration`, čiju je upotrebu vlasnik izričito odobrio za W1.17. Docker image/runtime, package-mapped E2E i CI/PR acceptance cijelog koda ostaju otvoreni. Full E2E ostaje odgođen do kraja vala. `BA-xcut-25` ostaje P2/otvoren; `BA-xcut-32`/W1.21 ostaje izvan scopea.