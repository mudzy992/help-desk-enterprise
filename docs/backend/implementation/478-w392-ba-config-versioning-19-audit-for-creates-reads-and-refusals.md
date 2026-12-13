# W3.92 — `BA-config-versioning-19`: audit za create, validate, čitanje sadržaja i odbijene pokušaje

**Datum:** 2026-10-29
**Nalaz:** [`BA-config-versioning-19`](../audits/30-config-versioning.md) (Create/validate/shadow/failure i read/export audit politika nije potpuna, P3)
**Veze:** [`W3.30`](427-w330-ba-config-versioning-03-validation-always-gates-activation.md) (validacija uvijek kapija), [`W3.31`](428-w331-ba-config-versioning-07-export-requires-identity-proof.md) (export + identitetski dokaz), [`W3.64`](431-w364-ba-config-versioning-12-shadow-evidence.md) (shadow kao događaj), [`W3.65`](432-w365-ba-config-versioning-13-package-identity.md) (anti-replay i ledger), [`W3.68`](435-w368-ba-config-versioning-16-retention-matrix.md) (retention matrica)
**Migracija:** **nema** — koriste se postojeće akcije/registri i tabela `AuditLog`.

## 1. Defekt

Control plane je imao audit za sve što je skupo i nepovratno (activation, rollback, export, import, shadow), a **ništa za ono što se radi najčešće**:

| radnja | audit prije | posljedica |
| --- | --- | --- |
| `POST /config-versions` (create) | **nema** | autor je postojao samo kao kolona `createdByUserId` — a retention prolaz (`W3.68`) tu kolonu **anonimizuje**, pa „ko je napravio ovaj kandidat" poslije isteka roka nije pitanje na koje baza ima odgovor |
| `POST /config-versions/:id/validate` | **nema** | presuda koja kapija aktivaciju (`W3.30`) nije imala ni autora ni rezultat; „validirano" je bila tvrdnja bez zapisa |
| `GET /:id/diff`, `GET /:id/apply-plan`, `POST /import/preview` | **nema** | diff i plan primjene vraćaju **sadržaj** konfiguracije; preview vraća razriješene settinge, šablone i katalog. Neko sa `configVersionRead` mogao je pročitati cijelu instalaciju i ne ostaviti trag — access review je mogao odgovoriti „ko je mijenjao", ne „ko je gledao" |
| odbijena `activate`/`rollback`/`shadow`/`import` | **nema** | odbijeni pokušaj je oblik **probing**-a; pad na `403`/`409`/`422` nije ostavljao ništa, pa se ponovljeni pokušaji nisu mogli ni prebrojati |
| export | ima (`config_version.export`, v3) | pokriveno `W3.31`; download je već bio događaj |
| shadow | ima (`config_version.shadow`, v2) | pokriveno `W3.64`; rezultat, uzorak i pokrivenost su u metadatima |

Nalaz nije bio „nema audit-a" nego **„audit nema politiku"**: nije bilo zapisano šta se auditira, a šta se namjerno ne auditira. Zato su i `create` i `validate` mogli ostati nevidljivi a da to niko ne primijeti.

## 2. Rješenje

### 2.1 Četiri nove akcije

| akcija | entitet | kada | metadata (allowlista) |
| --- | --- | --- | --- |
| `config_version.create` | `config_version` | uz kreiranje verzije | `version`, `status`, `hasReleaseNotes`, `rollbackOfVersion` |
| `config_version.validate` | `config_version` | poslije svake presude, `valid` ili ne | `version`, `status`, `valid`, `issueCount`, `codes` (do 10, unikatni) |
| `config_version.content_read` | `config_version` \| `config_package` | čitanje koje vraća **sadržaj** (`diff`, `apply_plan`, `import_preview`) | `operation`, `version`, `againstVersion`, `packageId`, `canImport`, `blockers`, `signature` |
| `config_version.attempt_refused` | `config_version` \| `config_package` | svaka odbijena mutacija | `operation`, `reason` (kod koji je pozivalac dobio), `version`, `packageId` |

Novi entity tip `config_package` (`auditLogEntityTypes.configPackage`) daje paketu vlastiti identitet: neuspješan import nema `ConfigVersion` red na koji bi se oslonio, a lažno ga pripisati verziji koju nije napravio bilo bi gore od nepostojećeg zapisa.

### 2.2 Create: zapis u **istoj** transakciji

`createConfigVersionRow` je dobio opcioni `withinTransaction` hook koji se izvršava unutar transakcije koja upisuje red, poslije inserta. `create()` kroz njega piše audit. Zato:

- nema stanja „verzija postoji, autor ne postoji" — ako audit padne, pada i kreiranje;
- retry numeracije (`W3.32`) **ponavlja** hook u novoj transakciji, pa nema duplog zapisa za jedan red.

### 2.3 Validate: presuda sa kodovima, bez sadržaja

`validate()` sada prima `actorUserId` i piše jedan red poslije presude — i kada je presuda **ne**. Bilježe se `codes` (jedinstveni, do 10), `issueCount`, `valid`, `version` i status reda **poslije** presude. Poruke se ne bilježe: one citiraju vrijednosti postavki, a audit nije druga kopija konfiguracije.

### 2.4 Čitanje sadržaja je strogo, odbijanje je best-effort

`ConfigVersionAuditService` drži politiku na jednom mjestu:

- **čitanje sadržaja je fail-closed** — ako se pristup ne može zapisati, pozivalac ne dobija konfiguraciju. Control plane čije je čitanje „ponekad auditirano" nije control plane sa pouzdanim auditom;
- **odbijanje je best-effort** — pozivalac je **već** odbijen; ako audit padne, pad zapisa se loguje (`warn`), a odgovor ostaje tačan `4xx`. Pretvaranje preciznog `409 PACKAGE_REPLAYED` u `500` zbog nedostupne audit tabele sakrilo bi od operatera pravi razlog.

### 2.5 Metadata čitanja se **ne** auditiraju — i to je sada odluka

`GET /config-versions` i `GET /config-versions/:id` vraćaju činjenice o redu (broj, status, autor, `snapshotIntegrity`), ne vrijednosti postavki. Njihov audit bi na svakih 5 s pollinga zakopao zanimljive redove pod šum — širi audit koji se ne može pročitati je gori od uskog koji može. Politika je zato eksplicitna: **sadržaj se auditira, metadata ne**.

### 2.6 Identitet paketa koji se ne može parsirati

Odbijen import nema ni `ConfigVersion` red ni pouzdan `packageId` (on je **unutar** manifesta, a manifest je upravo ono što ne valja). `packageEntityIdOf` zato koristi `packageId` kada postoji, inače `sha256:<hex>` **bajtova fajla**: stabilan kroz retry istog fajla, a ne otkriva ništa o sadržaju. Bez fajla i bez id-a — `unknown`, jer izmišljeni identitet je gori od priznatog nedostatka.

### 2.7 Ekran mora imati ime za svaki novi događaj

Audit ekran ne prevodi nepoznatu akciju — prikaže sirovi `config_version.content_read`. Zato su četiri akcije ušle u `knownAuditActions`, novi entitet u `knownAuditEntityTypes`, a devet novih metadata polja (`operation`, `reason` je već postojao; `valid`, `issueCount`, `codes`, `canImport`, `blockers`, `againstVersion`, `hasReleaseNotes`, `packageId`, `signature`) u `knownAuditMetadataFields`, svaki sa labelom u `bs` i `en`. Frontend katalog i backend konstante čuva postojeći `admin-ops-i18n-coverage.spec.ts` — bez ovog koraka paket je pao na frontend testu, što je i bio prvi crveni CI.

## 3. Dokaz

Novi/izmijenjeni specovi (svi kroz **stvarni** `appendAuditLog`, dakle kroz registar akcija i allowlistu metapodataka — bez mock-a pisca):

| spec | šta tvrdi |
| --- | --- |
| `config-version-audit.service.spec.ts` (novi, 5) | read piše `content_read` sa `operation`; paket nosi `config_package`; **snapshot ne prolazi** (`AUDIT_METADATA_FIELD_NOT_ALLOWED`); odbijeni zapis ne pretvara odbijanje u 500 i loguje; `reason` je kod pozivaoca |
| `config-version-audit-context.spec.ts` (novi, 5) | `packageId` ima prednost; digest je `sha256:` + 64 hex, stabilan i različit za različit sadržaj; `unknown` bez fajla; `readErrorCode` čita `code`, inače `http_400` |
| `create-config-version-row.spec.ts` (+2) | hook se izvršava **poslije** inserta i unutar iste transakcije (`lock → max → insert → hook`); ako hook padne, kreiranje pada |
| `config-version-status-cas.spec.ts` (+2) | `validate` bilježi presudu i autora; **negativna** presuda se takođe bilježi (`valid:false`, `issueCount`, `codes`) |
| `config-activation-validation-gate.spec.ts` (+1 tvrdnja) | `ROUTING_UNCOVERED` presuda ostavlja red sa `status: DRAFT` i kodom u `codes` |

Registri (`audit-log`): 4 akcije u schema registru (v1, `operational`), 4 u compatibility registru (dvije primaju oba entiteta), 4 konstante + entity tip `config_package`. `jest audit-log` **96 prošlo / 0 palo**; `jest config-versioning` **343 prošlo / 0 palo**; `check-audit-policy-mocks` zelen (nijedan spec ne gasi politiku).

Frontend: četiri labela akcija, `config_package` entitet i devet labela metadata polja u `bs`/`en`; `vitest run` **495 fajlova / 2033 testa prošlo** (uključujući `admin-ops-i18n-coverage.spec.ts`, 16 testova).

## 3a. CI dokaz

| run | šta je mjereno | ishod |
| --- | --- | --- |
| PR [#185](https://github.com/mudzy992/help-desk-enterprise/pull/185) `49036685715` (`ab5c5af`) | Backend build + test | ✓ 6m28s |
| | Backend PostgreSQL + Redis integration | ✓ 29m34s |
| | Backend container + supply chain | ✓ 3m15s |
| | Frontend build + test | ✓ 3m33s (prvi put **pao** — nedostajali labeli u `bs`/`en`) |
| | Docs guard | ✓ 9s |
| | k6 `49036685710` | ✓ 8m14s |
| | E2E critical flows | ✗ prvi prolaz (`15-workflow-unrouted-realtime`, stack outage u 23:01:00 UTC) → **rerun ✓ 11m33s** |
| merge-commit `49040915354` | sve | ✓ Backend 7m24s, PG+Redis 28m58s, container 3m40s, frontend 3m22s, Docs 10s, E2E 11m16s, k6 `49040915357` 8m31s |
| master `49046337961` (`76d5475`) | Backend build + test, container, frontend, Docs | ✓ |
| | E2E critical flows | ✗ „Wait for the merged revision to be deployed" — nema `results.json`, nijedan spec nije pokrenut; PG+Redis preskočen scope-om. Infra, ne paket |

## 4. Šta ostaje otvoreno

- `BA-config-versionning-20` (test matrica: concurrency/fault/parity) ostaje sljedeći paket `W3.93`.
- CLI `src/cli/config-package.ts` zove `importPackage` direktno: uspjeh je auditiran (u servisu), a **CLI preview** nije — CLI operator ima vlastiti `cliCommand` audit trag, pa preview kroz CLI nije posebno obilježen. Zapisano kao granica, ne kao nalaz.
- Historijski redovi (`ConfigVersion` prije `W3.92`) nemaju `create` zapis; popuna bi bila rekonstrukcija, a ne dokaz, pa nije rađena.
