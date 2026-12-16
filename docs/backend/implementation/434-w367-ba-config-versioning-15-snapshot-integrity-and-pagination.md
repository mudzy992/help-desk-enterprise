# W3.67 — `BA-config-versioning-15`: lista je stranica, a snimak ima otisak

**Datum:** 2026-12-12
**Nalaz:** [`BA-config-versioning-15`](../audits/30-config-versioning.md#9-shadow-diff-i-operativna-sigurnost) (list/get/diff nepaginirani; snapshot bez size/hash/corruption budžeta, P2)
**Veze:** [`W3.64`](431-w364-ba-config-versioning-12-shadow-evidence.md) (dokaz živi na redu verzije), [`W3.66`](433-w366-ba-config-versioning-14-package-field-budgets.md) (budžeti po polju za **ulaz**), [`W3.32`](429-w332-ba-config-versioning-08-10-identity-and-status-inside-transaction.md) (broj verzije se dodjeljuje pod lockom)

## 1. Defekt: snimak nije imao ni granicu ni otisak

`ConfigVersion.snapshot` je JSONB zapisan jednom i čitan godinama — kroz listu, diff, plan primjene, shadow, aktivaciju, rollback i izvoz. Red nije znao **koliko** snimak ima ni **šta** sadrži:

1. **`GET /config-versions` je vraćao cijelu tabelu.** Svaki red nosi puni snimak (~200 KB realno, do 8 MB poslije ovog paketa), a ekran prikazuje dvadesetak. Instalacija stara godinu dana plaćala je stotine parsiranja po otvaranju ekrana, a odgovor je rastao sa brojem verzija — bez ikakvog signala da postoji još.
2. **Jedan oštećen red rušio je cijelu listu.** `list()` je parsirao svaki zapis prije mapiranja, pa je `INVALID_CONFIG_SNAPSHOT` na istorijskom redu vraćao prazan ekran — i skrivao sve zdrave verzije.
3. **Nije bilo otiska.** Parser provjerava **oblik**, ne porijeklo. Red promijenjen izvan aplikacije (ručni SQL, djelimičan restore, oštećena stranica) izgledao je identično kao pravi — i bio bi primijenjen na živu konfiguraciju. Hash bi to razlikovao; nije ga bilo.
4. **`diff` je kopirao oba snimka u odgovor** bez ikakve granice veličine ili broja promjena.
5. **Nije bilo budžeta za veličinu.** Instalacija koja naraste (ogroman `settings` ili `schema`) plaćala je to na svakom čitanju, a niko nije mogao reći koliki je snimak.

## 2. Rješenje

### 2.1 Stranica umjesto tabele (bez migracije)

`GET /config-versions?limit=&cursor=&status=` vraća:

```
{ items: [...], hasMore: boolean, nextCursor: string | null }
```

- `limit` default **25**, maksimum **100** (DTO + service clamp; `limit=0` je 1, `NaN` je default).
- `cursor` je **broj verzije ispod koje se nastavlja** — kolona je `@unique` i nikad se ne mijenja, a brojevi se dodjeljuju pod lockom (`W3.32`), pa stranica ne može preskočiti ni ponoviti red dok iznad nje nastaju nove verzije.
- `status` filtrira na serveru (koristi ga kartica sistemskih postavki, koja traži `ACTIVE` umjesto da skenira prvu stranicu i nada se).
- Neispravan cursor (`0`, `-1`, `abc`, `1.5`, broj van `INT4`) je **400 `CONFIG_PAGE_CURSOR_INVALID`** — „stranica koju si tražio ne postoji" i „evo prve stranice" nisu isti odgovor.

`list` **više ne parsira snimke**. Sažetak po redu (`rollbackOfVersion`, `snapshotIntegrity`, `snapshotBytes`) čita se iz reda; oštećen red se prikaže kao `corrupt`, a stranica ostane da radi.

### 2.2 Otisak i budžet snimka (migracija `20271211100000_w367_snapshot_integrity`)

```
ConfigVersion
  snapshotHash   TEXT     — SHA-256 kanonske serializacije (ključevi sortirani)
  snapshotBytes  INTEGER  — kanonska veličina u bajtovima
```

- **Piše se u istoj naredbi kao snimak** (`createConfigVersionRow`), pa red ne može postojati sa snimkom i bez otiska.
- **Kanonska serializacija** sortira ključeve po **kodnim jedinicama**. `canonicalizeJson` iz change-log-a sortira `localeCompare`-om, što zavisi od ICU kolacije procesa; hash koji mora da se poklopi u drugom okruženju ne smije da zavisi od toga — zato ovaj modul sortira sam. JSONB ne čuva redoslijed ključeva, pa je kanonizacija uslov da hash opisuje **sadržaj**, ne slučajni redoslijed.
- **Budžet pisanja:** snimak veći od **8 MiB** se odbija prije nego red nastane (`413 CONFIG_SNAPSHOT_TOO_LARGE`, `context.bytes/maxBytes`). Nema načina da prevelika verzija postane aktivabilna.
- **Provjera na čitanju:** `readVerifiedConfigSnapshot()` prvo poredi otisak, pa parsira. Razlika je **409 `CONFIG_SNAPSHOT_CORRUPTED`** sa `context { version, expectedHash, actualHash, expectedBytes, actualBytes }` — sadržaj se ne prikazuje, ne diffa, ne izvozi i ne primjenjuje.
- Tri stanja su javna: `ok` (otisak odgovara), `untracked` (red prije ove kolone — prijavljeno, ne pretpostavljeno), `corrupt` (ne odgovara).

Provjera je ugrađena svuda gdje se iz snimka **odlučuje**: `get`, `diff` (oba kraka), `applyPlan`, `validate`, `activate`, `shadow` (kandidat i aktivni baseline), `rollback` (cilj), i **izvoz paketa** — jer izvoz oštećenog snimka šalje korumpiranu konfiguraciju u drugu instalaciju, gdje „kod nas je već bilo pokvareno" postaje tuđi problem.

### 2.3 Diff ima budžet

| budžet | vrijednost | efekat |
| --- | --- | --- |
| veličina svakog kraka | 8 MiB | `413 CONFIG_SNAPSHOT_TOO_LARGE` (`context.scope = 'diff'`) |
| broj promijenjenih putanja | 5 000 | `409 CONFIG_DIFF_TOO_LARGE` (`context.changes/maxChanges`) |

Veličina se čita iz `snapshotBytes` (zapisano pri pisanju), a računa iz sadržaja za redove bez kolone — tabela bez kolone je upravo slučaj kada veličina još nije poznata.

### 2.4 Backfill: `OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh config-version-snapshots`

Migracija dodaje kolone, ne otiske. Postojeće redove fingerprintuje CLI:

```
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh config-version-snapshots verify
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh config-version-snapshots backfill  # read-only preview
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh config-version-snapshots backfill \
  --apply --reason "fingerprint legacy snapshots" --operator admin@example.invalid \
  --confirm "config-version-snapshots@staging:<target-fingerprint>" \
  --operation-id 8be08176-1297-47f2-b9a7-f037cbb070b8
```

`backfill` fingerprintuje **samo** redove bez otiska i koristi W1.17 persisted checkpoint. `--operation-id` je UUID koji veže command version, target, safe input manifest i state na version-keyset continuation boundary; čuvati ga zajedno sa istim `--limit` vrijednostima za restart/resume. Ako ga operator ne zada, apply generiše i ispiše UUID prije prve mutacije. Svaki bounded chunk zapisuje hashove, cursor/count/state digest, checkpoint event i `cli.command.executed` audit u istoj PostgreSQL transakciji. Target/input/state mismatch i aktivni lease odbijaju nastavak; expired lease može se preuzeti, a stale worker je fenced. `backfill` nikad ne prepisuje postojeći hash. Neslaganje se **nikad ne „popravlja"**: stari hash je dokaz da se sadržaj pomjerio, a prepisivanje bi izbrisalo dokaz. `verify` izlazi sa kodom 1 ako nađe ijedan `corrupt`, a `backfill` sa istim kodom samo prijavi; oba rade u bounded keyset batch-evima po verziji bez učitavanja cijele tabele u memoriju.

Za restart pokreni istu `backfill --apply` komandu na istom declared targetu, sa istim `--limit` i **istim** UUID-em: `--operation-id 8be08176-1297-47f2-b9a7-f037cbb070b8`. Pri svakom pokušaju se ponovo provjeravaju aktivni administratorski operator, razlog i target-bound potvrda. Drugi input digest, target ili promijenjeni još-neobrađeni page state se ne spaja sa starim operationom; nakon takvog mismatch-a pregledati stanje i započeti novu svjesno odobrenu operaciju.

## 3. Dokaz

| nivo | fajl | šta pokriva |
| --- | --- | --- |
| unit | `config-snapshot-integrity.spec.ts` (6) | hash nezavisan od redoslijeda ključeva, redoslijed nizova značajan, sortiranje po kodnim jedinicama a ne lokali; budžet pisanja (413 + `context`); `untracked`/`ok`/`corrupt`; razlika daje oba hasha i **ne parsira** sadržaj; sažetak ne baca na malformiranom redu; diff budžet za red bez kolone |
| unit | `config-version-page.spec.ts` (3) | clamp limita (0, −10, `NaN`, 100+), cursor samo kao broj verzije, `hasMore`/`nextCursor` uvijek zajedno, prazna stranica |
| unit | `config-versioning.list.spec.ts` (6) | stranica bez parsiranja snimka (snimak ne izlazi u redu liste); cursor + `status` proslijeđeni; oštećen red prikazan kao `corrupt` bez rušenja stranice; neispravan cursor odbijen **prije** upita; `get` odbija izmijenjen snimak; red bez otiska se i dalje čita kao `untracked`; diff odbija izmijenjen krak, preveliki krak i previše promjena |
| unit | `create-config-version-row.spec.ts` (+2) | hash i veličina u istoj naredbi kao snimak; preveliki snimak odbijen **prije** inserta |
| unit | `config-version-snapshots.spec.ts` (4) | tri stanja i imena oštećenih verzija; `backfill` traži samo redove bez otiska; mismatch se prijavljuje, ne prepisuje; operation ID se normalizuje/validira, a safe input digest veže normalizovani page size |
| integration (registrovano; lokalno preskočeno) | `cli-operation-checkpoints.integration.spec.ts` (3 scenarija) | restart/lease fencing, target/input/state mismatch, konkurentni claim, audit rollback i W1.17 `config-version-snapshots backfill` caller na PostgreSQL-u; lokalno nije izvršeno jer `PRIVACY_IT_DATABASE_URL` nije postavljen |
| unit | `database-runtime-contract.spec.ts` | readiness je vezan na novu migraciju (literalno, svjesna izmjena) |
| frontend | `critical-api-parsers.spec.ts` (+1) | stranica se parsira; stari oblik (goli niz) pada; `hasMore` bez `nextCursor` (i obrnuto) pada; nepoznato stanje otiska pada |
| frontend | `use-config-versions.spec.tsx` (+2, ukupno 5) | `loadMore` dodaje stranicu **tačno jednom** (duplikat iz inkluzivnog cursora se odbacuje); zaostali „load more" ne lijepi se na noviju osvježenu listu; `hasMore`/`nextCursor` prate server |

Ukupno: backend `config-versioning + cli + settings` **92 suite / 536 testova**, frontend **489 fajlova / 1 988 testova**, `eslint` i `prettier --check` čisti na obje strane.

**Migracija:** `20271211100000_w367_snapshot_integrity` (aditivna: dvije nullable kolone + dva CHECK-a; nijedan red se ne prepisuje). Sentinel `expectedSchemaMigration` je podignut na nju, pa `/health` ostaje fail-closed dok migracija ne bude primijenjena.

**Bez regresije ugovora:** `-14` budžeti ulaza, format 2, potpisni prsten i anti-replay ledger ostaju netaknuti; izvoz/uvoz paketa rade isto, uz jednu razliku — izvoz odbija izmijenjen snimak.

## 4. Šta ostaje otvoreno

- **`-16`** (retention: `ConfigVersion`/change-log/`importMeta` duplikacija) nije dirano; manji snimak znači manju kopiju, ali matrica zadržavanja ne postoji.
- **`-17`** (cache invalidation cross-instance) ostaje.
- **Kompresija snimka** nije uvedena: budžet (8 MiB) i hash rješavaju granicu i integritet, a kompresija bi promijenila format koji čitaju i CLI i paket-izvoz. Ako se pokaže potreba, to je nova stavka.
- **Brojači na tabovima statusa** (`config-version-status-tabs`) i dalje broje **učitane** verzije, ne cijelu tabelu. Sa paginacijom to znači „25 učitano", a „load more" ih proširuje; tačan `count` po statusu je nova stavka (traži `groupBy` endpoint), ne dio ovog ugovora.
- **Tabele starije od ove verzije** ostaju `untracked` dok neko ne pokrene `backfill`; API ih prikazuje i čita, ali drift za njih nije dokaziv — to je i razlog zašto stanje ima svoje ime.
