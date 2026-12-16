# W1.17 — `BA-xcut-25`: zajednički CLI safety framework

**Status plana:** odobren; implementacija i lokalna validacija su u toku. `BA-xcut-25` ostaje otvoren dok se ne ispune svi acceptance i CI gateovi.<br>
**Val:** 1, Faza 4 — ostatak Vala 1<br>
**Nalaz:** `BA-xcut-25` (P2) — CLI-ji nemaju zajednički target fingerprint/operator audit/transaction safety framework.<br>
**Izvori:** [Execution plan §4 i §6](../../../docs/backend/EXECUTION-PLAN-REMAINING.md), [audit 44 §11](../../../docs/backend/audits/44-cross-cutting-infrastructure.md#11-cli-seed-i-operativni-blast-radius), [W1.5 baseline](../../../docs/backend/implementation/337-w15-cli-target-guard-operator-audit.md).<br>
**Zavisan prethodni closeout:** W1.16 `BA-xcut-22` zatvoren nakon PR #211 mergea na `953b219`; master rerun [`49550716843`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49550716843) je zelen, a korisnik je potvrdio uspješan produkcijski redeploy.<br>
**Baza plana:** branch `arena/864951a6-help-desk-enterprise`, HEAD/base `07cf821db0da98d4afc0a906681516f7e295884d`.

## Problem i cilj

W1.5 je uveo `backend/src/cli/safety/` za `assets-seed-demo`, ali ostali DB-operativni CLI-ji i dalje imaju različite argumente, target identitet, operator/audit pokrivenost, transakcijske limite i resumability. W1.17 treba proširiti tu osnovu u zajednički, testabilan ugovor koji se primjenjuje prema svakoj komandi registrovanoj u inventaru — bez pretpostavke da je svaki CLI mutirajući ili da svaka radnja traži isti nivo odobrenja.

Cilj je da nijedna write-capable komanda ne može tiho primijeniti promjenu na neimenovanu bazu ili izvršiti neograničen batch; operator može dokazati ko/zašto/gdje, a djelimičan posao može nastaviti samo uz isti target i isti input manifest. Read-only i bootstrap komande dobijaju eksplicitnu klasifikaciju umjesto da budu prisilno stavljene u interaktivni apply tok.

## Predloženi acceptance contract

1. **Kanonizovan CLI inventar:** svaki backend CLI/DB maintenance entrypoint ima manifest zapis: mode (`read-only`, `dry-run/apply`, `bootstrap`, `test-only`), dopušteni side-effecti, environment/target politika, audit politika, bounded budget i checkpoint/idempotency odluka. Novi ili neklasifikovani DB CLI ruši guard.
2. **Target identitet:** operativna komanda traži eksplicitni `--environment`; fingerprint se pravi od normalizovanog hosta/porta/database identiteta i nikad ne uključuje kredencijale. Ispis, audit i errori ne otkrivaju `DATABASE_URL`, passworde, secret vrijednosti ni input sadržaj.
3. **Write authorization:** `--apply` je eksplicitan CLI argument, ne env varijabla; razlog, stvarni aktivni admin operator, komanda/target vezana potvrda i `--allow-production` su obavezni gdje je write politika tako definisana. Read-only/dry-run ostaje bez DB writea i ne izmišlja operatora.
4. **Fail-closed audit:** `started` se trajno evidentira prije prvog writea. Završni ishod, counts i before/after manifest digest se bilježe u zatvorenom schema ugovoru. Audit je testiran kroz pravi `prepareAuditEntry`; neuspjeh audit gatea znači nula poslovnih writeova.
5. **Transaction/statement safety:** batchi imaju izmjerene, konačne granice po statementima, broju redova i transakcijskom trajanju. Svaki chunk je atomaran, ponovljiv ili ima checkpoint. Odbijanje prekoračenja ostavlja poznat commit boundary i može se nastaviti samo uz verifikovan operation/target/input identitet.
6. **Produkcijska zabrana za `ensure-e2e-actors`:** komanda fail-closed odbija `NODE_ENV=production` i target deklarisan kao production prije kreiranja DB/Redis klijenta. Zabrana ne zavisi od `E2E_ALLOW_REAL_ACCOUNTS`, `--allow-policy-violation`, `--reset-mfa` ni operatorske discipline i nema production override. Produkcijski runtime artefakt ne izlaže test-only executable/alias. Opt-in E2E actor provisioning smije raditi samo kroz test-only runner prema izolovanoj, potrošnoj E2E bazi/stacku koji nije produkcija; ne smije se fallbackati na `docker exec` u production backendu niti na production-equivalent read-only inventory target. Lozinke ostaju stdin-only. Ako trenutni workflow target ne može biti dokazan kao neprodukcijski, zaustaviti se i tražiti owner odluku umjesto pokušaja provisioning-a.
7. **Granica W1.21:** W1.17 ne premješta seed/maintenance client na common pool, ne mijenja startup/metrics instrumentation i ne zatvara `BA-xcut-32`. Za `db:seed` se klasifikuje safety/bootstrap poziv; client consolidation ostaje W1.21.

## Predloženi tehnički smjer i sigurnosne granice

- Proširiti W1.5 target/invocation/operator-audit primitivе u jedan tipizirani safety context i eksplicitni command manifest; ne kopirati različite parsere po CLI-ju.
- `AuditLog` / `cli.command.executed` ostaju evidence; durable resume koristi dedicated persisted checkpoint store, jer audit retention/redaction ne garantuju checkpoint availability. Chunks atomically commituju business write, checkpoint state/event i audit event; čuvati samo versioned target/input identity, safe typed cursor, aggregate counts i digests, bez PII/secret payload.
- User je 2026-10-29 odabrao dedicated store i odobrio tačno jednu W1.17 migraciju `20280118120000_w117_cli_operation_checkpoints`, iza prethodnog latest `20280117120000_w386_audit_webhook_bigint_counters`. Named exception je hard-coded u gateu, zabilježen s baseline countom 106, i reflected u order/sentinel. Ne dozvoljava drugi future prefix, ne renames/backdates applied migrations, i nije deployment approval. Prisma schema/migracija i generic fenced store su sada implementirani lokalno.
- Budžete kalibrisati prema sadašnjem PostgreSQL runtime ugovoru i stvarnim command batchima; ne uvoditi proizvoljne vrijednosti niti zavisiti od W1.21 common-pool promjene.
- Početni workflow je koristio `docker exec` u udaljenom backend containeru; W1.17 izmjena je uklonila taj put i dodala runner-side/test-only provisioning iza pozitivne API attestation i eksplicitnih target pinova, uz opcionalni verifikovani SSH DB tunnel. Statički guardi prolaze, ali live CI/E2E izvršavanje i stvarni dokaz da stack potrošan/neprodukcijski još nedostaju. Ako target ne može biti potvrđen, opt-in provisioning mora ostati disabled/fail-closed. Runner-side CLI nije zaobilazni put do produkcije.

## Faze

1. [Inventar i policy matrix](01_phase-inventory-policy.md)
2. [Zajednički target/invocation/operator audit](02_phase-common-guard-audit.md)
3. [Transaction, statement i checkpoint ugovor](03_phase-batch-safety-checkpoint.md)
4. [Adoption po komandi i production exclusion](04_phase-adoption-production-exclusion.md)
5. [Acceptance, CI i dokumentacioni closeout](05_phase-acceptance-closeout.md)

## Gateovi

- Ne implementirati dok korisnik ne odobri plan.
- Prije bilo kakve dodatne migration-prefix iznimke stati i tražiti zasebnu odluku. Jedini odobreni DB migration je W1.17 `20280118120000`; migracija i dalje ne smije biti primijenjena/deployed bez real-DB/CI acceptance.
- Ne mijenjati prethodne neuspješne Perf zaključke; W1.16 closeout ih izričito ne pripisuje rate limiteru.
- Ne dirati `BA-xcut-32`/W1.21 common seed pool/metrics/startup put.
- Sačuvati E2E ugovor: lozinke ne idu u argv, output, workflow annotation ili audit metadata.
- Izmjene CI/Docker artefakta moraju dokazati da E2E setup više ne zavisi od test-only CLI-ja u production runtime imageu.

## Status / handoff

Plan je odobren, a W1.17 implementacija i lokalna validacija su u toku. Action-schema v2 i canonical digest helper postoje; generic checkpoint schema/migration/store sada su lokalno implementirani iza tačno jedne user-approved chronology iznimke (`20280118120000`). `config-version-snapshots backfill` je prvi production CLI call-site u radnom stablu koji predaje safe input digest i cursor-aware transaction state reader u fenced shared store; command version je 2. Drugi command-specific checkpoint systems ostaju zasebni. Real-PostgreSQL spec (uključujući caller test) je registrovan ali lokalno nije izvršen; Docker image/runtime, E2E, CI/PR i DB acceptance još nedostaju. Exception approval nije deployment approval; `BA-xcut-25` ostaje P2/open. Trenutni status, potvrđeni gateovi i acceptance uslovi nalaze se u [izvještaju 490](../../../docs/backend/implementation/490-w117-ba-xcut-25-cli-safety-framework.md). Scope ostaje kanonski audit 44 §11 i Execution Plan W1.17; ovaj folder je radni plan/handoff, ne izvor scopea.