# W1.8 — `BA-xcut-13`: expand / backfill / contract linter za migracije

**Datum:** 2026-10-29
**Val:** 1 (production safety perimeter), Faza 4
**Nalaz:** `BA-xcut-13` (P2) — „Migracije nemaju expand/backfill/contract linter i destruction approval manifest"
**Prethodnik:** W1.2 ([`01-production-safety-perimeter.md`](01-production-safety-perimeter.md)) je uveo destruktivni approval manifest i SHA-256 odobrenja; ovaj paket dodaje lifecycle dio koji tamo nije postojao.

## 1. Nalaz i njegova granica

Destruktivni manifest **je** postojao prije ovog paketa (`ops/migrations/destructive-approvals.json`, 16 unosa, CI gate `db:migration-policy:check`). Nedostajalo je troje:

1. **faza migracije nije postojala kao pojam** — nije se znalo da li fajl samo proširuje šemu, popunjava redove ili je odbacio stari oblik;
2. **redoslijed nije bio provjeren** — `SET NOT NULL` bez ijednog upisa u tu tabelu prije njega je prošao kao „nije destruktivno", a to je tačno oblik koji obori deploy na tabeli koja nije prazna;
3. **destrukcija se tražila jednim regexom po cijelom fajlu, uključujući komentare** — pa je i lažno prijavljivala i mogla promašiti.

Mjereno na korpusu od **154 migracije** (2026-10-29):

| Provjera | Rezultat |
|---|---|
| Migracije koje stari regex prijavi kao destruktivne | 14 |
| …od toga **samo zbog komentara** | **4** (`20260923120000`, `20260923140000`, `20260924120000`, `20260924140000`) |
| Migracije sa `SET NOT NULL` | 6 |
| …sa `SET NOT NULL` bez ijednog upisa u tabelu | **1** (`20270314090000_mfa_recovery_code_hmac`, obrazložen ispod) |
| Migracije sa izvršnim contract SQL | 12 |
| …bez unosa u approval manifestu | **3** (`20260911140000`, `20270314090000`, `20271026030000`) |
| Migracije koje u jednom fajlu rade više od jedne faze | **11** |

## 2. Šta je implementirano

`backend/scripts/migration-lifecycle.mjs` — čist, testabilan modul bez baze:

- **`stripSqlComments`** — komentari (`--`, `/* */`) se zamjenjuju razmacima uz očuvanje offseta; string literal se preskače u cjelini (uključujući `''` escape); dvostruki navodnik je *identifikator* i ostaje, jer pravila matchuju na njemu; dolar-quoted tijelo ostaje kod, samo se literal unutra blankira.
- **`splitStatements`** — dijeli na `;` van dolar-quoted tijela i van zagrada, pa `DO $$ … $$` ostaje jedna naredba.
- **`classifyStatement`** — jedna naredba → `expand` | `backfill` | `contract` | `unknown`, sa tabelom i kolonama. `ALTER TABLE` se čita **po klauzulama**, pa `ADD COLUMN …, DROP COLUMN …` u istoj naredbi daje oba `kinds`;
  neprepoznata naredba je `unknown`, nikad „aditivna".
- **`analyzeMigration`** — faze fajla, brojevi, `writesMoreThanOnePhase` i nalazi:
  - `set-not-null-bez-backfilla` — `SET NOT NULL` bez **prethodnog** upisa u tu tabelu (UPDATE/INSERT/skopiran DELETE) ili pražnjenja (unscoped DELETE / TRUNCATE) — prazna tabela je legitiman slučaj;
  - `add-not-null-bez-defaulta` — `ADD COLUMN … NOT NULL` bez `DEFAULT` na tabeli koja može imati redove;
  - `unscoped-delete-bez-approvala` — `DELETE FROM` bez `WHERE`.
- **`validateMigrationLifecycle(migrations, approvals, exceptions)`** — kapija. Contract SQL traži **hashovano odobrenje** (isti format i isti fajl kao do sada, pa postojeći unosi ostaju valjani); miješane faze traže **izuzetak**; izuzetak sa nepoznatim kodom, praznim razlogom ili bez migracije je greška; mrtav unos u bilo kojem manifestu je greška.
- **`summarize`** — izvještaj po migraciji (`--report`), da se odluka vidi, a ne samo „pass".

`ops/migrations/lifecycle-exceptions.json` — 11 izuzetaka, svaki sa **tačnim SHA-256** SQL fajla i razlogom. To nije prešutan waiver: svaki je vidljiv u repozitoriju, hash vezuje izuzetak za tačan sadržaj, i svaka kasnija izmjena fajla ga obara.

Tri migracije bez odobrenja dobile su unos u `destructive-approvals.json` **sa obrazloženjem**, jer su već primijenjene i ne mijenjaju se:

| Migracija | Zašto je odobrena |
|---|---|
| `20260911140000_ticket_attachment_uploader` | backfill dodjeljuje priloge prvom korisniku, redovi bez korisnika se brišu **skopiranim** `DELETE`, pa `SET NOT NULL` |
| `20270314090000_mfa_recovery_code_hmac` | legacy nekeyed SHA-256 kodovi se ne mogu pretvoriti u HMAC bez plaintexta — svjesno se invalidiraju; TOTP ostaje, korisnici izdaju nove kodove. `DELETE FROM` bez `WHERE` **je** namjeran, i sada je kao takav odobren |
| `20271026030000_break_glass_atomic_boundary` | `correlationId` je deterministički izveden iz `id` (`md5('break-glass:' \|\| id)`), pa `SET NOT NULL` ne može pasti; ništa se ne briše |

## 3. CI

Novi korak u `.github/workflows/ci.yml` (job `backend-integration`, odnosno „Backend PostgreSQL + Redis integration", odmah poslije politike odobrenja — tu već teče `db:migrate:release` replay, pa linter i replay dolaze iz istog joba):

```yaml
- name: Enforce expand / backfill / contract migration lifecycle
  run: npm run db:migration-lifecycle:check && npm run db:migration-lifecycle:test
```

`package.json` dobija `db:migration-lifecycle:check|report|test`. YAML validiran (`yaml.safe_load`), `run:` korak provjeren `bash -n`, `node --test scripts/check-workflows-yaml.test.mjs` 16/16.

## 4. Dokaz

```
✓ migration policy: 154 migrations, destructive SQL approval hashes valid     (nepromijenjen gate)
✓ migration lifecycle: 154 migracija, 1175 expand / 74 backfill / 27 contract,
  11 miješanih faza (sve sa izuzetkom), bez set-not-null-bez-backfill nalaza
migration-lifecycle.test.mjs: 15/15
```

Testovi pokrivaju **oba** pravca stare greške, na stvarnom korpusu:

- komentar koji pominje `DROP COLUMN` **nije** destruktivan, a isti tekst bez `--` **jeste**;
- string literal sa `DROP TABLE` unutra se ne čita kao SQL;
- `SET NOT NULL` bez upisa **jeste** nalaz; sa upisom **nije**; sa pražnjenjem tabele **nije**;
- jedan `ALTER TABLE` sa više klauzula daje oba `kinds`;
- miješane faze su blokirane bez izuzetka, prolaze sa tačnim hashom, padaju sa stale hashom;
- contract bez odobrenja / stale hash / prazan razlog / mrtav unos / nepoznat kod izuzetka — sve odbijeno;
- **negativni dokaz**: umjetna migracija `SET NOT NULL` bez backfilla je uhvaćena na stvarnom korpusu, a komentar-only `DROP COLUMN` ne proizvodi lažni zahtjev za odobrenjem.

## 5. Granica i šta ostaje otvoreno

- linter je **statički**; ne dokazuje da je backfill pokrio sve redove (to radi migracija sama, ili real-PostgreSQL replay koji već postoji u CI-ju), niti mjeri lock trajanje;
- fazna pravila pokrivaju obrasce koji u korpusu postoje; nova vrsta naredbe je `unknown` i **prolazi kao `unknown`** samo zato što se ne klasifikuje kao contract — namjerno konzervativno, ali ne potpuno (npr. `CREATE INDEX CONCURRENTLY` vs običan `CREATE INDEX` se ne razlikuju po lock riziku);
- `BA-xcut-14` (migration timestampi do 2027-10) ostaje sljedeći paket `W1.9`; ovaj paket ne dira hronologiju.

## 6. Ponovna nezavisna provjera i korekcija gatea (2026-12-19)

Nezavisna reproba nakon W1.8 otkrila je dva konkretna propusta u gore navedenoj implementaciji: dollar-quoted tijela su bila zamijenjena sa `<body>` prije klasifikacije, pa se contract naredba unutar `DO $$ ... $$` mogla prijaviti kao expand; te `unknown` naredbe su ostajale bez greške u `validateMigrationLifecycle`, iako su klasifikovane kao unknown. Tvrdnja iz §5 da je to „namjerno konzervativno” nije bila fail-closed i ne zadovoljava nalaz.

Korekcija na aktivnoj grani:

- scanner zadržava PL/pgSQL kod u dollar-quoted tijelu, ali i dalje uklanja SQL komentare i string literale; `DO` contract DDL i svaki dinamički `EXECUTE` zahtijevaju contract approval (dinamički SQL se konzervativno tretira kao contract jer se njegov sadržaj može sastaviti u runtime-u);
- nepoznata naredba više ne može proći gate: dobija `nepoznata-sql-naredba`; naredbe iz postojećeg korpusa su klasifikovane po stvarnom sadržaju, a `VACUUM FULL` test dokazuje fail-closed ponašanje;
- klasifikacija `DROP TRIGGER` je contract. Time je otkrivena miješana faza u `20271221100000_w372_change_log_chain`; lifecycle exception manifest sada dokumentuje taj postojeći trigger-enforcement cutover, vezan za SHA-256 `50412c1f61a8b73b40f27bd29bc2c4494d8f0b360d40eeea5a6482bf21abce1c`. SQL migracija nije mijenjana niti se nova migracija dodaje.

Lokalni dokaz nakon korekcije: `migration-lifecycle.test.mjs` **17/17**; lifecycle gate prolazi na **155 migracija**, **1192 expand / 78 backfill / 33 contract**, **12** miješanih faza sa hashovanim izuzecima i bez `set-not-null-bez-backfill`; nepoznatih naredbi u korpusu nema. Regresijski test pokriva `TRUNCATE` u DO tijelu, bezazlene riječi u literalima/komentarima, dinamički `EXECUTE` i odbijanje unknown naredbe.

Bez migracije i DB write operacija. Historijski zelen CI iz §4 dokazuje raniju implementaciju, ne ovu korekciju. Master CI run `50451250682` na `83adb74625f74ccd7bba5bc61aeb5acd022d4f0f` imao je Backend build/test, PostgreSQL+Redis integraciju (uključujući lifecycle gate) i Docs guard zeleni; E2E critical flows još je bio u toku pri provjeri. Run `50237789841` ostaje prethodni crveni baseline (E2E activation `P2002`/stack outage); njegova trijaža i CI korekcije su odvojeno navedene u PR [#215](https://github.com/mudzy992/help-desk-enterprise/pull/215), čije su provjere u toku. U ovom korekcijskom zapisu nema tvrdnje da je redeploy proveden.
