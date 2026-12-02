# W3.13 — `BA-privacy-02`: anonimizacija ima trajni per-fazni manifest i nastavlja se

**Datum:** 2026-12-04
**Nalaz:** [`BA-privacy-02`](../audits/11-privacy.md#ba-privacy-02--anonimizacija-je-trajno-parcijalna-pri-mid-flight-kvaru) (P1, `privacy`, XL)
**Veze:** [`W3.12`](409-w312-ba-privacy-01-legal-hold-manage.md) (`BA-privacy-01`), [`W3.15`](EXECUTION-PLAN-REMAINING.md) (`BA-privacy-04`, audit redaction), [`W2.51`](390-w251-bulk-reset-durable-manifest.md) (isti obrazac: durable manifest + resume + `PARTIAL`)

## 1. Nalaz

`AnonymizationService.execute` je bio **jedan `try` oko cijele inventure**: guard, sadržaj, audit, `finalizeUser`, ledger. Faze su pojedinačno idempotentne, ali nigdje nije bilo zapisa **koja je faza prošla**. Posljedice su bile tri, i sve tri su tihe:

- **`FAILED` je lagao u obje strane.** Kvar poslije `content` znači da su sesije, membershipi, notifikacije i dio teksta već obrisani — a red je pisao `FAILED`, status koji čitaocu kaže „ništa nije urađeno".
- **Ponovni pokušaj je počinjao iznova.** Worker je ponovo zvao monolit; pošto su faze idempotentne to nije dupliralo podatke, ali je ponovo brojalo i vraćalo **nove** brojeve, pa izvještaj nije dokazivao šta je prvi prolaz uradio.
- **Nije bilo završne provjere.** `COMPLETED` se pisao zato što nijedan poziv nije bacio izuzetak — ne zato što je provjereno da subjekta više nema.

Acceptance nalaza traži: *crash poslije svake faze nastavlja do istog kompletnog rezultata bez dodatnog gubitka*, uz durable per-step manifest, idempotentne executore, preflight snapshot, resumable checkpoints, reconciliation i jasno terminalno `PARTIAL`.

## 2. Rješenje

### 2.1 Faze i manifest

Novi `anonymization/erasure-manifest.ts` (bez Prisma tipova — testira se bez baze) definiše **sedam faza u jedinom dozvoljenom redu**:

| Faza | Šta radi |
| --- | --- |
| `guard` | blokade, super-admin invarijanta, preflight snapshot (`scrubTickets`, `heldTickets`) |
| `content` | inventura: tekstovi tiketa, prilozi, lični redovi, mentions, izvještaji, imenik |
| `audit` | redakcija audit loga za subjekt + tombstones |
| `finalize` | `User` red i redovi oko njega, **u jednoj transakciji** |
| `principal-context` | objava nove `authzVersion` i opoziv socket sesija |
| `ledger` | append u erasure ledger + best-effort brisanje zakazanih transfer fajlova (ne mijenja ishod) |
| `reconcile` | ponovno brojanje „ima li još nečega" prije nego se tvrdi potpunost |

`PrivacyErasureStep` (migracija `20271202190000_w313_erasure_step_manifest`, **aditivna**) drži jedan red po `(erasureId, stepKey)`: `status` (`RUNNING`/`COMPLETED`/`FAILED`), `attempts`, `detail` (JSONB), `error`, `startedAt`/`finishedAt`. Red se piše **prije** faze (`RUNNING`) i zatvara **poslije** nje, pa proces koji umre usred faze ostavlja dokaz **koja** je faza bila u toku.

`planErasureSteps` preskače **samo** `COMPLETED`. Faza koja je ostala `RUNNING` (prekinuta) i faza `FAILED` se ponavljaju — svi handleri su idempotentni, pa je replay siguran; manifest obećava samo da se **zatvorene** faze ne ponavljaju. Prvi `FAILED` zaustavlja run: `finalize` se nikad ne izvršava poslije faze koja je pala.

### 2.2 Ishod: `COMPLETED` / `PARTIAL` / `FAILED`

`resolveErasureOutcome` izvodi status iz redova, a ne iz odsustva izuzetka:

- **sve faze `COMPLETED`** → `COMPLETED` (upisuje ga **samo** `finishCompleted`, poslije `reconcile`);
- **bar jedna zatvorena** → `PARTIAL`, `error = "<faza>: <razlog>"`, `report.stepsCompleted` + `report.stepsOwed`;
- **nijedna** → `FAILED` (staro značenje, sada tačno).

`PARTIAL` je pravi status, ne trik: nalazi se u `erasureStatuses`/`ErasureStatus`, u `openStatuses` (blokira drugi zahtjev za istog subjekta dok se ne zatvori) i u frontendu (`statusTones.PARTIAL: "warning"`, polling nastavlja da prati red jer ga worker nastavlja). `finalizeUser` više **ne** piše `COMPLETED`/`completedAt` — transakcija bilježi šta je promijenila, a konačnu riječ daje manifest.

### 2.3 Resume i granica pokušaja

`maintain()` (worker) uzima `QUEUED`, stari `RUNNING` **i `PARTIAL`**. `execute()` tvrdi red uslovnim `updateMany` (`QUEUED`, stari `RUNNING`, `PARTIAL`), pa dva workera ne mogu raditi istu erasure. Faza koja je pala tri puta (`erasureStepMaxAttempts = 3`) prestaje da se automatski nastavlja — čeka operatera umjesto da troši worker.

Resumed run ne mora ponavljati `content`/`audit` da bi dobio brojeve: `mergeStepDetails` čita `detail` zatvorenih faza, pa `finalize`, `ledger`, `reconcile` i izvještaj koriste ono što je prvi prolaz zapisao.

### 2.4 `reconcile` — potpunost se provjerava

`reconcile` broji `sessions`, `notifications`, `roles`, `groups`, `attachments` (samo kad je `deleteOwnAttachments`) i stanje `User` reda (`userNotAnonymized`, `userStillActive`). Bilo koji nenulti brojač ⇒ `reconcile_leftovers:<key=value,…>` ⇒ `PARTIAL`. Ovo je namjerno **jeftino** (sedam `count`-ova), ne ponovna inventura: cilj je da `COMPLETED` nikad ne bude tvrdnja bez provjere.

### 2.5 Čitanje

`GET /privacy/anonymization/erasures/:id` vraća `steps[]` (`stepKey`, `status`, `attempts`, `error`, `startedAt`, `finishedAt`, `detail`) — operater vidi šta je prošlo i koja faza je dužna. Lista ostaje lagani indeks (`steps: null`), da se ne plaća N+1 za svaki red.

## 3. Dokaz

**Unit, bez baze** — `anonymization/erasure-manifest.spec.ts` (**13**, in-memory store sa istim ugovorom):

1. sve faze u redu, `COMPLETED` samo kad su sve zatvorene, `reconcile` je posljednja;
2. **`it.each` po svakoj od 7 faza**: pad poslije nje ⇒ `PARTIAL` (ili `FAILED` kad je prva), a drugi proces nastavlja **tačno od nje** i završava `COMPLETED`; zatvorene faze se **ne** izvršavaju ponovo (`secondRuns[closed]` je `undefined`);
3. prvi `FAILED` zaustavlja run — `finalize` se ne poziva poslije pada `content`;
4. faza prekinuta u `RUNNING` ostaje u planu;
5. `resolveErasureOutcome` imenuje dužnu fazu (nema „ništa se nije dogodilo");
6. brojevi preskočene faze se prenose dalje (`mergeStepDetails`);
7. faza bez handlera se **bilježi** (`missing_handler:<faza>`), ne preskače tiho.

**Integracija, stvarni PostgreSQL** — `anonymization.integration.spec.ts` (**+3**):

1. kvar u `finalize` ⇒ `PARTIAL` sa `stepsCompleted=[guard,content,audit]`, `stepsOwed=finalize`, redovi tačno 4 faze; `maintain()` nastavlja ⇒ `COMPLETED`, sve 7 faza `COMPLETED`, **`attempts` netaknut (1) za zatvorene faze i `2` samo za `finalize`**; tačno **jedan** `privacy.subject.anonymized` audit red (nema duplog finaliziranja);
2. `reconcile` nađe `userStillActive=1` ⇒ `PARTIAL` sa `reconcile_leftovers:...`; retry ponavlja **samo** `reconcile` (`content.attempts = 1`) i zatvara erasure;
3. faza koja trajno pada: poslije tri pokušaja worker je **prestaje** nastavljati (red ostaje `PARTIAL`, `attempts = 3`).

Lokalno: `jest src/modules/privacy` — **29 suite / 167 testova** prolazi, 3 integracione suite `skipped` bez `PRIVACY_IT_DATABASE_URL` (CI ih pokreće uz Postgres). `tsc --noEmit` zelen.

## 4. Migracija i kompatibilnost

- Jedna **aditivna** tabela + dva indeksa; `ON DELETE CASCADE` na `PrivacyErasure`, pa postojeći `privacy-replay` test koji briše erasure red i dalje prolazi.
- `PrivacyErasure.status` je `varchar` — **`PARTIAL` ne traži promjenu tipa** ni backfill. Redovi bez `PrivacyErasureStep` historije su „nijedna faza nije zapisana" i ponašaju se kao stari `QUEUED`.
- `expectedSchemaMigration` u `database-runtime-contract.ts` podignut na novu migraciju (`db:migration-policy:check` **133** migracije, `db:validate` zelen). `database-runtime-contract.spec.ts` pinuje taj literal **namjerno** — i on je ažuriran u istom paketu, jer nova migracija mora biti svjesna izmjena, ne nešto što test izvodi.

**Jedna regresija uhvaćena u CI-ju i popravljena ovdje:** prva verzija `finishCompleted`/`finishPartial` **zamjenjivala** je `report` brojevima sadržaja, pa su nestali brojevi koje je `finalizeUser` commitovao u svojoj transakciji (`assetTransfers`, `assetTransferFilesQueued`, `assetTransferTextReplacements`) — postojeći integracioni test to je uhvatio. Sada `mergeReport` spaja **zapisan** report sa onim što manifest zna (i tako resumed run, u kojem je `finalize` preskočen, zadržava iste brojeve).

## 5. CI napomene (iz ovog runa)

Tri CI nalaza su popravljena u istom paketu jer su blokirala zelenu kapiju, a nijedan nije bio posljedica logike paketa:

- **`Backend PostgreSQL + Redis integration` je jednom otkazan na plafonu od 25 min** (run `46831256785`, korak je stajao 23m20s). Isti posao je sa podignutim plafonom od **45 min** prošao za **16m16s** (run `46837266290`, `success`) — dakle plafon je bio preblizu trajanju posla, ne premali. Novi plafon je isti smisao kao kod E2E posla: zaustavlja vis, ne ocjenjuje brzinu. **Taj zeleni prolaz je ujedno dokaz integracionih testova iz §3** — 130 izolovanih baza, uključujući `anonymization.integration.spec.ts` sa tri nova scenarija.
- **`Backend container + supply chain`** je pao na novoobjavljeni **CVE-2026-140044** (`busybox`/`busybox-binsh`/`ssl_client` `1.37.0-r31`, fix `r32`) u pinovanoj baznoj slici — ista klasa kao raniji `libssl3`/`libcrypto3` nalazi. Runtime stage sada podiže i busybox na `>= 1.37.0-r32`, uz obrazloženje u Dockerfile-u; posao je zelen u runu `46837266290`, a `container:check` i njegov test prolaze.
- **`Frontend build + test` je padao na client-neutral guardu, i to zbog `master`-a, ne zbog paketa:** commit `1bf792b7` („SAMBA") upisao je konkretan domen klijenta u `ops/dev/samba-ad/.env.example` i `docker-compose.yml`. Guard je pao i na `master`-u (run `46835403479`). Fixture je sada ponovo neutralan (`example.lab`), a domen ostaje podesiv kroz `SEED_MAIL_DOMAIN`, `LDAP_BASE_DN`, `LDAP_BIND_USER` i `SAMBA_FQDN` u `.env` (koji nije u gitu).

**E2E kapija na PR-u ne mjeri ovaj paket.** Stack je zajednički za sve refove i deploya se iz `master`, pa smoke podskup (`01,02,03,15,22,54,63`, jer diff sadrži i putanje koje mapa ne prepoznaje) izvršava **master** build. Dva crvena E2E prolaza na ovom PR-u nisu bila tvrdnje o kodu: prvi je pao na `63-groups-ou-lifecycle` sa `UND_ERR_CONNECT_TIMEOUT` prema `https://api.desk.ba101.top` (stack nije bio dostupan iz runnera — istovremeni `master` push pokreće rebuild tog stacka), drugi na realtime socket testu u `15-workflow-unrouted-realtime`. Dokaz paketa su zato unit testovi i PostgreSQL integracija iz §3, a E2E se pušta ponovo kad stack bude stabilan.

## 6. Granica

- **`reconcile` nije ponovna inventura.** Provjerava tabele koje erasure mora isprazniti; tekst tiketa i storage fajlovi se ne skeniraju ponovo (to je `BA-privacy-05`, cross-store durability, i `BA-privacy-10`, ledger).
- **`PARTIAL` ne znači „ništa nije urađeno".** Zato nosi ime faze i `report.stepsCompleted`; UI ga prikazuje kao `warning`, ne kao grešku.
- **Faza koja trajno pada ne eskalira sama.** Poslije 3 pokušaja red čeka operatera; nema automatskog dead-lettera ni alarma — to je kandidat za zaseban paket (observability, isti obrazac kao `W2.66`).
- **E2E nepogođen**: `20-privacy.spec.ts` pokriva sretan put; mid-flight kvar se dokazuje integracijom, ne browserom.
